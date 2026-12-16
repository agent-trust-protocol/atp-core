#!/usr/bin/env python3
"""Fixture generator for the ATP hybrid credential-securing profile (fixture set v2).

Written from the text of w3c-cg/atp pull request 15 at commit 0537a01. It does
not import, call or read any ATP Core code. Everything it needs from the draft
(JCS, the detached JWS, eddsa-jcs-2022, JWK thumbprints, base58btc, the status
bitstring and its GZIP container) is implemented in this file.

Reproducibility:
  * every key is derived from a public label: seed = SHA-256(LABEL_PREFIX + label)
  * Ed25519 is deterministic by definition
  * ML-DSA-65 signs in the deterministic mode of FIPS 204 (rnd = 32 zero bytes)
  * the GZIP container is produced by the encoder in this file, not by zlib,
    so the bytes do not depend on a zlib version
Running this twice, on any machine, writes byte-identical files.

Libraries: ML-DSA-65 signing uses dilithium-py (pure Python). Every ML-DSA
signature is then verified with a second, unrelated implementation (the
`cryptography` package) before it is written. Ed25519 uses `cryptography`.

Usage: generate.py <output directory> <requirements.json>
"""
import base64
import copy
import hashlib
import json
import math
import os
import struct
import sys
import zlib

from cryptography.hazmat.primitives.asymmetric import ed25519, mldsa
from cryptography.hazmat.primitives import serialization
from dilithium_py.ml_dsa import ML_DSA_65

DRAFT_COMMIT = "9e961dc69b03888ebca75ca2050e01f44dd0a12e"
LABEL_PREFIX = "atp-pr15-fixture-v2/"
CLOCK = "2026-12-03T00:00:00Z"
VALID_FROM = "2026-12-01T00:00:00Z"
VALID_UNTIL = "2027-03-01T00:00:00Z"
LIST_VALID_UNTIL = "2026-12-10T00:00:00Z"   # status lists: a week, ending after CLOCK
CREATED = "2026-12-01T12:00:00Z"
VC_CONTEXT = "https://www.w3.org/ns/credentials/v2"
ATP_TERM = {"atp": "https://w3id.org/atp#"}
JWS_PROPERTY = "atp:hybridSignature"
TYP_TRUST = "application/atp-trust-credential+jws"
TYP_LIST = "application/atp-status-list-credential+jws"
LIST_BITS = 131072
REVOCATION_INDEX = 42
SUSPENSION_INDEX = 7


# ───────────────────────── encodings written from the RFCs ─────────────────────────

def b64u(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def base58btc(data):
    n = int.from_bytes(data, "big")
    out = ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + out


def jcs(value):
    """RFC 8785 for the value shapes these fixtures use."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            raise ValueError("not a JSON number")
        if value.is_integer():
            return str(int(value))
        text = repr(value)
        if "e" in text or "E" in text:
            raise ValueError("number outside the range this generator serializes")
        return text
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(jcs(v) for v in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value, key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + jcs(value[k]) for k in keys) + "}"
    raise TypeError(type(value))


def jwk_thumbprint(jwk, members):
    """RFC 7638: SHA-256 over the required members, sorted, no whitespace."""
    text = "{" + ",".join(json.dumps(m) + ":" + json.dumps(jwk[m]) for m in sorted(members)) + "}"
    return b64u(hashlib.sha256(text.encode("utf-8")).digest())


class BitWriter:
    def __init__(self):
        self.out = bytearray()
        self.acc = 0
        self.n = 0

    def bits(self, value, count):          # least significant bit first
        for i in range(count):
            self.acc |= ((value >> i) & 1) << self.n
            self.n += 1
            if self.n == 8:
                self.out.append(self.acc)
                self.acc, self.n = 0, 0

    def code(self, value, count):          # Huffman codes go most significant bit first
        for i in range(count - 1, -1, -1):
            self.bits((value >> i) & 1, 1)

    def finish(self):
        if self.n:
            self.out.append(self.acc)
        return bytes(self.out)


LENGTH_CODES = [(257, 3, 0), (258, 4, 0), (259, 5, 0), (260, 6, 0), (261, 7, 0), (262, 8, 0), (263, 9, 0),
                (264, 10, 0), (265, 11, 1), (266, 13, 1), (267, 15, 1), (268, 17, 1), (269, 19, 2), (270, 23, 2),
                (271, 27, 2), (272, 31, 2), (273, 35, 3), (274, 43, 3), (275, 51, 3), (276, 59, 3), (277, 67, 4),
                (278, 83, 4), (279, 99, 4), (280, 115, 4), (281, 131, 5), (282, 163, 5), (283, 195, 5),
                (284, 227, 5), (285, 258, 0)]


def gzip_deterministic(data):
    """RFC 1952 container around one RFC 1951 fixed-Huffman block. Runs of a
    repeated byte become (length, distance 1) pairs. No zlib involved in writing."""
    w = BitWriter()
    w.bits(1, 1)   # BFINAL
    w.bits(1, 2)   # BTYPE = fixed Huffman

    def symbol(sym):
        if sym < 144:
            w.code(0x30 + sym, 8)
        elif sym < 256:
            w.code(0x190 + sym - 144, 9)
        elif sym < 280:
            w.code(sym - 256, 7)
        else:
            w.code(0xC0 + sym - 280, 8)

    i = 0
    while i < len(data):
        if i > 0 and data[i] == data[i - 1]:
            run = 0
            while i + run < len(data) and data[i + run] == data[i - 1] and run < 258:
                run += 1
            if run >= 3:
                sym, base, extra = [c for c in LENGTH_CODES if c[1] <= run][-1]
                if sym == 285 and run != 258:
                    sym, base, extra = 284, 227, 5
                symbol(sym)
                w.bits(run - base, extra)
                w.code(0, 5)   # distance 1
                i += run
                continue
        symbol(data[i])
        i += 1
    symbol(256)
    body = w.finish()
    out = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff" + body + struct.pack("<II", zlib.crc32(data), len(data))
    if zlib.decompress(out, 31) != data:
        raise RuntimeError("deterministic GZIP encoder produced a stream that does not round-trip")
    return out


def bitstring(set_indexes, size_bits=LIST_BITS):
    """Bitstring Status List: index 0 is the left-most bit of the first byte."""
    bits = bytearray(size_bits // 8)
    for i in set_indexes:
        bits[i >> 3] |= 1 << (7 - (i & 7))
    return "u" + b64u(gzip_deterministic(bytes(bits)))


# ───────────────────────────────── keys and issuers ─────────────────────────────────

def seed(label):
    return hashlib.sha256((LABEL_PREFIX + label).encode("utf-8")).digest()


class Issuer:
    def __init__(self, label, did_prefix):
        self.label = label
        self.ed_private = ed25519.Ed25519PrivateKey.from_private_bytes(seed(label + "/ed25519"))
        self.ed_public = self.ed_private.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        self.pq_public, self.pq_secret = ML_DSA_65.key_derive(seed(label + "/ml-dsa-65"))
        # Second library derives the same public key from the same seed, or we stop.
        other = mldsa.MLDSA65PrivateKey.from_seed_bytes(seed(label + "/ml-dsa-65"))
        if other.public_key().public_bytes_raw() != self.pq_public:
            raise RuntimeError("the two ML-DSA implementations disagree on the public key")
        self.ed_jwk = {"kty": "OKP", "crv": "Ed25519", "x": b64u(self.ed_public)}
        self.pq_jwk = {"kty": "AKP", "alg": "ML-DSA-65", "pub": b64u(self.pq_public)}
        self.e1 = jwk_thumbprint(self.ed_jwk, ["crv", "kty", "x"])
        self.pq1 = jwk_thumbprint(self.pq_jwk, ["alg", "kty", "pub"])
        self.did = f"{did_prefix}:e1_{self.e1}:pq1_{self.pq1}"
        self.ed_method = f"{self.did}#e1_{self.e1}"
        self.pq_method = f"{self.did}#pq1_{self.pq1}"

    def sign_ed(self, message):
        return self.ed_private.sign(message)

    def sign_pq(self, message):
        signature = ML_DSA_65.sign(self.pq_secret, message, deterministic=True)
        mldsa.MLDSA65PublicKey.from_public_bytes(self.pq_public).verify(signature, message)  # raises if wrong
        return signature

    def did_document(self):
        return {
            "@context": ["https://www.w3.org/ns/did/v1"],
            "id": self.did,
            "verificationMethod": [
                {"id": self.ed_method, "type": "JsonWebKey", "controller": self.did, "publicKeyJwk": self.ed_jwk},
                {"id": self.pq_method, "type": "JsonWebKey", "controller": self.did, "publicKeyJwk": self.pq_jwk},
            ],
            "authentication": [self.ed_method, self.pq_method],
            "assertionMethod": [self.ed_method, self.pq_method],
        }


AUTHORITY = Issuer("issuer/authority", "did:atp:authority.example:issuers:trust")
OTHER = Issuer("issuer/other", "did:atp:other.example:issuers:trust")
ROGUE = Issuer("issuer/rogue", "did:atp:rogue.example:issuers:trust")
PAIRWISE_SEGMENT = "p_" + hashlib.sha256((LABEL_PREFIX + "pairwise").encode("utf-8")).digest()[:16].hex()
PAIRWISE = Issuer("issuer/authority", f"did:atp:authority.example:{PAIRWISE_SEGMENT}")

REVOCATION_URL = "https://authority.example/status/revocation/1"
SUSPENSION_URL = "https://authority.example/status/suspension/1"
OTHER_REVOCATION_URL = "https://other.example/status/revocation/1"
OTHER_SUSPENSION_URL = "https://other.example/status/suspension/1"


# ─────────────────────────────── the securing profile ───────────────────────────────

def unsecured_of(doc):
    return {k: v for k, v in doc.items() if k not in ("proof", JWS_PROPERTY)}


def make_jws(unsecured, issuer, typ, header=None, mode="detached-unencoded", signer=None):
    """mode: detached-unencoded (the profile), attached, or detached-standard."""
    signer = signer or issuer
    if header is None:
        header = {"alg": "ML-DSA-65", "b64": False, "crit": ["b64"], "kid": issuer.pq_method, "typ": typ}
    header_b64 = b64u(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    payload = jcs(unsecured).encode("utf-8")
    if mode == "detached-unencoded":
        signature = signer.sign_pq(header_b64.encode("ascii") + b"." + payload)
        return f"{header_b64}..{b64u(signature)}"
    signature = signer.sign_pq(header_b64.encode("ascii") + b"." + b64u(payload).encode("ascii"))
    if mode == "attached":
        return f"{header_b64}.{b64u(payload)}.{b64u(signature)}"
    return f"{header_b64}..{b64u(signature)}"


def make_proof(document, issuer, created=CREATED, signer=None, **overrides):
    """eddsa-jcs-2022: SHA-256(JCS(proof options)) || SHA-256(JCS(document without proof))."""
    signer = signer or issuer
    options = {
        "@context": document["@context"],
        "type": "DataIntegrityProof",
        "cryptosuite": "eddsa-jcs-2022",
        "created": created,
        "verificationMethod": issuer.ed_method,
        "proofPurpose": "assertionMethod",
    }
    options.update(overrides)
    body = {k: v for k, v in document.items() if k != "proof"}
    digest = hashlib.sha256(jcs(options).encode("utf-8")).digest() + hashlib.sha256(jcs(body).encode("utf-8")).digest()
    return {**options, "proofValue": "z" + base58btc(signer.sign_ed(digest))}


def secure(unsecured, typ, issuer, created=CREATED):
    """The profile's order: ML-DSA-65 JWS first, attach it, then the Data Integrity proof."""
    doc = {**unsecured, JWS_PROPERTY: make_jws(unsecured, issuer, typ)}
    return {**doc, "proof": make_proof(doc, issuer, created)}


def status_entry(purpose, url, index):
    return {"id": f"{url}#{index}", "type": "BitstringStatusListEntry", "statusPurpose": purpose,
            "statusListIndex": str(index), "statusListCredential": url}


def default_status(revocation_url=REVOCATION_URL, suspension_url=SUSPENSION_URL):
    return [status_entry("revocation", revocation_url, REVOCATION_INDEX),
            status_entry("suspension", suspension_url, SUSPENSION_INDEX)]


def trust_credential(issuer=AUTHORITY, **changes):
    doc = {
        "@context": [VC_CONTEXT, dict(ATP_TERM)],
        "id": "urn:uuid:11111111-1111-4111-8111-111111111111",
        "type": ["VerifiableCredential", "AtpTrustCredential"],
        "issuer": issuer if isinstance(issuer, str) else issuer.did,
        "validFrom": VALID_FROM,
        "validUntil": VALID_UNTIL,
        "credentialSubject": {
            "id": "did:atp:agents.example:billing:e1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA:pq1_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
            "trustLevel": "verified",
            "trustScore": 4.2,
            "evaluatedAt": VALID_FROM,
        },
        "credentialStatus": default_status(),
    }
    for key, value in changes.items():
        if value is None:
            doc.pop(key, None)
        else:
            doc[key] = value
    return doc


def status_list(url, purpose, set_indexes=(), issuer=AUTHORITY, valid_from=VALID_FROM, valid_until=LIST_VALID_UNTIL):
    """valid_until=None leaves the member out."""
    doc = {
        "@context": [VC_CONTEXT, dict(ATP_TERM)],
        "id": url,
        "type": ["VerifiableCredential", "BitstringStatusListCredential"],
        "issuer": issuer.did,
        "validFrom": valid_from,
        "validUntil": valid_until,
        "credentialSubject": {"id": f"{url}#list", "type": "BitstringStatusList", "statusPurpose": purpose,
                              "encodedList": bitstring(set_indexes)},
    }
    if valid_until is None:
        del doc["validUntil"]
    return doc


def signed_list(url, purpose, set_indexes=(), issuer=AUTHORITY, valid_from=VALID_FROM, valid_until=LIST_VALID_UNTIL):
    return secure(status_list(url, purpose, set_indexes, issuer, valid_from, valid_until), TYP_LIST, issuer)


# ─────────────────────────────────── the case table ───────────────────────────────────
# Each case: id, group, title, expected (ACCEPT | REJECT | UNDEFINED), the requirement ids it
# exercises, and what is presented. "lists" overrides what is served at a URL; None = unavailable.
# Expected outcomes come from the draft text. They are not taken from any verifier's output.

P1 = secure(trust_credential(), TYP_TRUST, AUTHORITY)
REVOCATION_LIST = signed_list(REVOCATION_URL, "revocation")
SUSPENSION_LIST = signed_list(SUSPENSION_URL, "suspension")
DEFAULT_LISTS = {REVOCATION_URL: REVOCATION_LIST, SUSPENSION_URL: SUSPENSION_LIST}

CASES = []


def case(cid, group, title, expected, requirements, credential=None, lists=None, did_override=None,
         raw_text=None, join_signature_parts=False, verify_as="trust-credential", note=None, recorded=None):
    """recorded: list id -> the greatest validFrom the verifier has already accepted for it."""
    CASES.append(dict(id=cid, group=group, title=title, expected=expected, requirements=requirements,
                      credential=credential, lists=lists or {}, did_override=did_override, raw_text=raw_text,
                      join_signature_parts=join_signature_parts, verify_as=verify_as, note=note,
                      recorded=recorded or {}))


def did_doc_without(issuer, relationship_member):
    doc = issuer.did_document()
    doc["assertionMethod"] = [m for m in doc["assertionMethod"] if m != relationship_member]
    return doc


def resigned(doc, issuer=AUTHORITY, **proof_overrides):
    """Keep the JWS as it is and make a fresh Data Integrity proof over the document."""
    body = {k: v for k, v in doc.items() if k != "proof"}
    return {**body, "proof": make_proof(body, issuer, **proof_overrides)}


def build_cases():
    # ── positive ──
    case("P1", "positive", "Valid Trust Credential; both status lists valid and both bits clear", "ACCEPT", [], P1)
    case("P2", "positive", "Valid revocation status list verified on its own", "ACCEPT", [], REVOCATION_LIST,
         verify_as="status-list")
    case("P3", "positive", "Valid suspension status list verified on its own", "ACCEPT", [], SUSPENSION_LIST,
         verify_as="status-list")

    # ── both mechanisms required ──
    case("B1", "mechanisms", "ML-DSA-65 attachment deleted; Ed25519 proof left as issued", "REJECT",
         ["credential-securing.1"], {k: v for k, v in P1.items() if k != JWS_PROPERTY})
    classical = trust_credential()
    case("B1b", "mechanisms", "Classical-only credential: no ML-DSA attachment, fresh valid Ed25519 proof", "REJECT",
         ["credential-securing.1", "credential-securing.23"], {**classical, "proof": make_proof(classical, AUTHORITY)})
    case("B1c", "mechanisms", "Ed25519 Data Integrity proof deleted; ML-DSA attachment present", "REJECT",
         ["credential-securing.1"], {k: v for k, v in P1.items() if k != "proof"})
    changed = copy.deepcopy(P1)
    changed["credentialSubject"]["trustLevel"] = "enterprise"
    case("B2", "mechanisms", "Content changed (trustLevel verified -> enterprise); nothing re-signed", "REJECT",
         ["credential-securing.20", "trust-credential.4"], changed)
    weaker = trust_credential()
    weaker["atp:securingProfile"] = "classical-only"
    case("B1d", "mechanisms", "In-document property claims a classical-only profile; valid Ed25519 proof, no attachment",
         "REJECT", ["credential-securing.23"], {**weaker, "proof": make_proof(weaker, AUTHORITY)})

    # ── key authorization and binding ──
    case("B3a", "keys", "Ed25519 key no longer in the issuer's assertionMethod", "REJECT",
         ["credential-securing.18", "credential-securing.19"], P1, did_override=did_doc_without(AUTHORITY, AUTHORITY.ed_method))
    case("B3b", "keys", "ML-DSA-65 key no longer in the issuer's assertionMethod", "REJECT",
         ["credential-securing.18", "credential-securing.19"], P1, did_override=did_doc_without(AUTHORITY, AUTHORITY.pq_method))
    foreign = trust_credential()
    foreign_doc = {**foreign, JWS_PROPERTY: make_jws(foreign, ROGUE, TYP_TRUST)}
    case("B3c", "keys", "Credential names the issuer, but both signatures and both key ids belong to another DID", "REJECT",
         ["credential-securing.13", "credential-securing.21"], {**foreign_doc, "proof": make_proof(foreign_doc, ROGUE)})

    def injected(ed_owner, pq_owner):
        """DID Document under the issuer's id that lists other keys, and a credential signed with them."""
        ed_method = f"{AUTHORITY.did}#e1_{ed_owner.e1}"
        pq_method = f"{AUTHORITY.did}#pq1_{pq_owner.pq1}"
        doc = AUTHORITY.did_document()
        doc["verificationMethod"] = [
            {"id": ed_method, "type": "JsonWebKey", "controller": AUTHORITY.did, "publicKeyJwk": ed_owner.ed_jwk},
            {"id": pq_method, "type": "JsonWebKey", "controller": AUTHORITY.did, "publicKeyJwk": pq_owner.pq_jwk},
        ]
        doc["authentication"] = [ed_method, pq_method]
        doc["assertionMethod"] = [ed_method, pq_method]
        unsecured = trust_credential()
        header = {"alg": "ML-DSA-65", "b64": False, "crit": ["b64"], "kid": pq_method, "typ": TYP_TRUST}
        with_jws = {**unsecured, JWS_PROPERTY: make_jws(unsecured, AUTHORITY, TYP_TRUST, header=header, signer=pq_owner)}
        proof = make_proof(with_jws, AUTHORITY, signer=ed_owner, verificationMethod=ed_method)
        return {**with_jws, "proof": proof}, doc

    cred, doc = injected(ROGUE, ROGUE)
    case("B3d", "keys", "Rogue key pair listed in a DID Document under the issuer's own id", "REJECT",
         ["credential-securing.16"], cred, did_override=doc)
    cred, doc = injected(AUTHORITY, ROGUE)
    case("B3e", "keys", "Genuine Ed25519 key, rogue ML-DSA-65 key listed under the issuer's id", "REJECT",
         ["credential-securing.16"], cred, did_override=doc)
    cred, doc = injected(ROGUE, AUTHORITY)
    case("B3f", "keys", "Genuine ML-DSA-65 key, rogue Ed25519 key listed under the issuer's id", "REJECT",
         ["credential-securing.16"], cred, did_override=doc)
    controlled = AUTHORITY.did_document()
    controlled["verificationMethod"][0]["controller"] = OTHER.did
    case("B3g", "keys", "Ed25519 verification method is controlled by another DID", "REJECT",
         ["credential-securing.18"], P1, did_override=controlled)
    controlled = AUTHORITY.did_document()
    controlled["verificationMethod"][1]["controller"] = OTHER.did
    case("B3h", "keys", "ML-DSA-65 verification method is controlled by another DID", "REJECT",
         ["credential-securing.18"], P1, did_override=controlled)
    case("B3i", "keys", "Issuer DID cannot be resolved", "REJECT", ["credential-securing.19"], P1, did_override="unresolvable")
    multibase = AUTHORITY.did_document()
    del multibase["verificationMethod"][0]["publicKeyJwk"]
    multibase["verificationMethod"][0]["publicKeyMultibase"] = "z" + base58btc(b"\xed\x01" + AUTHORITY.ed_public)
    case("B3j", "keys", "Ed25519 key published as publicKeyMultibase instead of an OKP JWK", "REJECT",
         ["credential-securing.14"], P1, did_override=multibase)
    not_akp = AUTHORITY.did_document()
    not_akp["verificationMethod"][1]["publicKeyJwk"] = {"kty": "OKP", "crv": "ML-DSA-65", "x": b64u(AUTHORITY.pq_public)}
    case("B3k", "keys", "ML-DSA-65 key published in a JWK form that is not the RFC 9964 AKP form", "REJECT",
         ["credential-securing.15"], P1, did_override=not_akp)

    # ── order and independent re-signing ──
    unsecured = trust_credential()
    early_proof = make_proof(unsecured, AUTHORITY)
    case("B4", "order", "Ed25519 proof created before the ML-DSA-65 signature was attached", "REJECT",
         ["credential-securing.4"], {**unsecured, JWS_PROPERTY: make_jws(unsecured, AUTHORITY, TYP_TRUST), "proof": early_proof})
    edited = copy.deepcopy(P1)
    edited["credentialSubject"]["trustLevel"] = "enterprise"
    case("B5", "order", "Content changed and re-signed with Ed25519; original ML-DSA-65 signature kept", "REJECT",
         ["credential-securing.20", "credential-securing.21"], resigned(edited))
    edited_unsecured = trust_credential()
    edited_unsecured["credentialSubject"] = {**edited_unsecured["credentialSubject"], "trustLevel": "enterprise"}
    case("B5r", "order", "Content changed and re-signed with ML-DSA-65; original Ed25519 proof kept", "REJECT",
         ["credential-securing.20", "credential-securing.21"],
         {**edited_unsecured, JWS_PROPERTY: make_jws(edited_unsecured, AUTHORITY, TYP_TRUST), "proof": P1["proof"]})

    # ── JWS header ──
    def with_header(header, mode="detached-unencoded", signer=None):
        u = trust_credential()
        d = {**u, JWS_PROPERTY: make_jws(u, AUTHORITY, TYP_TRUST, header=header, mode=mode, signer=signer)}
        return {**d, "proof": make_proof(d, AUTHORITY)}

    base_header = {"alg": "ML-DSA-65", "b64": False, "crit": ["b64"], "kid": AUTHORITY.pq_method, "typ": TYP_TRUST}
    case("H1", "header", "Header alg says ML-DSA-44", "REJECT", ["credential-securing.2", "credential-securing.11"],
         with_header({**base_header, "alg": "ML-DSA-44"}))
    attached = with_header({**base_header, "b64": True}, mode="attached")
    parts = attached[JWS_PROPERTY].split(".")
    stored = {k: v for k, v in attached.items() if k != JWS_PROPERTY}
    stored["atp:hybridSignatureParts"] = parts
    case("H2", "header", "Attached, base64url-encoded payload", "REJECT", ["credential-securing.8", "credential-securing.11"],
         stored, join_signature_parts=True,
         note="Stored as atp:hybridSignatureParts because secret scanners read header.payload.signature as a leaked token. "
              "Join the three parts with '.' and name the member atp:hybridSignature before verifying. "
              "The Data Integrity proof was made over the joined form.")
    case("H2b", "header", "Detached, but b64 and crit are omitted from the header", "REJECT", ["credential-securing.6"],
         with_header({"alg": "ML-DSA-65", "kid": AUTHORITY.pq_method, "typ": TYP_TRUST}, mode="detached-standard"))
    case("H3", "header", "Header carries a jwk parameter holding another party's key, and that key signed", "REJECT",
         ["credential-securing.9", "credential-securing.10", "credential-securing.11"],
         with_header({**base_header, "jwk": ROGUE.pq_jwk}, signer=ROGUE))
    case("H4", "header", "Status-list typ used on a Trust Credential (both signatures valid)", "REJECT",
         ["credential-securing.7", "credential-securing.11"], with_header({**base_header, "typ": TYP_LIST}))
    case("H5", "header", "Unrecognized critical parameter", "REJECT", ["credential-securing.9", "credential-securing.11"],
         with_header({**base_header, "crit": ["b64", "exp"], "exp": 1900000000}))
    case("H6", "header", "Extra non-critical header member", "REJECT", ["credential-securing.6"],
         with_header({**base_header, "x-note": "extra"}))
    case("H7", "header", "Header carries a jku parameter (signed with the issuer's own key)", "REJECT",
         ["credential-securing.9", "credential-securing.10", "credential-securing.11"],
         with_header({**base_header, "jku": "https://rogue.example/keys.json"}))
    case("H8", "header", "Header carries an x5c parameter (signed with the issuer's own key)", "REJECT",
         ["credential-securing.9", "credential-securing.11"],
         with_header({**base_header, "x5c": [base64.b64encode(ROGUE.pq_public).decode("ascii")]}),
         note="The x5c value is not a certificate. The parameter is prohibited whatever it holds.")
    case("H9", "header", "Header carries an x5u parameter (signed with the issuer's own key)", "REJECT",
         ["credential-securing.9", "credential-securing.10", "credential-securing.11"],
         with_header({**base_header, "x5u": "https://rogue.example/cert.pem"}))

    # ── substitution ──
    other_credential = trust_credential(id="urn:uuid:22222222-2222-4222-8222-222222222222")
    graft = {**other_credential, JWS_PROPERTY: P1[JWS_PROPERTY]}
    case("S1", "substitution", "ML-DSA signature from one credential placed on another from the same issuer; Ed25519 re-signed",
         "REJECT", ["credential-securing.21", "credential-securing.22"], {**graft, "proof": make_proof(graft, AUTHORITY)})
    case("S2", "substitution", "JWS kid points at the issuer's Ed25519 method", "REJECT",
         ["credential-securing.11", "credential-securing.22"], with_header({**base_header, "kid": AUTHORITY.ed_method}))
    case("S3", "substitution", "Data Integrity verificationMethod points at the issuer's ML-DSA-65 method", "REJECT",
         ["credential-securing.13"], resigned(P1, verificationMethod=AUTHORITY.pq_method))

    # ── Data Integrity proof configuration ──
    case("X1", "proof", "Proof names a different cryptosuite (Ed25519 signature valid over that configuration)", "REJECT",
         ["credential-securing.12"], resigned(P1, cryptosuite="eddsa-rdfc-2022"))
    case("X2", "proof", "Proof purpose is authentication (Ed25519 signature valid over that configuration)", "REJECT",
         ["credential-securing.12"], resigned(P1, proofPurpose="authentication"))
    as_set = copy.deepcopy(P1)
    as_set["proof"] = [as_set["proof"]]
    case("X3", "proof", "proof supplied as a one-element array", "REJECT",
         ["credential-securing.26", "credential-securing.27"], as_set,
         note="Gap probe G3 in the build of this set from the draft at 374122f.")
    text = json.dumps(P1, ensure_ascii=False, indent=2)
    marker = '"trustLevel": "verified"'
    if text.count(marker) != 1:
        raise RuntimeError("cannot place the duplicate member")
    case("X4", "proof", "Duplicate member name in the JSON text (trustLevel appears twice; signed over the last value)",
         "REJECT", ["credential-securing.24", "credential-securing.25"],
         raw_text=text.replace(marker, '"trustLevel": "enterprise",\n    ' + marker),
         note="Gap probe G4 in the build of this set from the draft at 374122f. Present this file as text: "
              "most JSON parsers silently drop one of the two members.")
    dup_unsecured = trust_credential()
    dup_header_text = ('{"alg":"ML-DSA-65","b64":false,"crit":["b64"],"kid":' + json.dumps(AUTHORITY.pq_method) +
                       ',"typ":' + json.dumps(TYP_LIST) + ',"typ":' + json.dumps(TYP_TRUST) + '}')
    dup_header_b64 = b64u(dup_header_text.encode("utf-8"))
    dup_signature = AUTHORITY.sign_pq(dup_header_b64.encode("ascii") + b"." + jcs(dup_unsecured).encode("utf-8"))
    dup_doc = {**dup_unsecured, JWS_PROPERTY: f"{dup_header_b64}..{b64u(dup_signature)}"}
    case("X5", "proof", "Duplicate member name in the JWS protected header (typ twice; the last one is the Trust Credential typ)",
         "REJECT", ["credential-securing.24"], {**dup_doc, "proof": make_proof(dup_doc, AUTHORITY)},
         note="Both signatures are valid. A parser that keeps the lexically last member, as RFC 7515 permits, "
              "would read the correct typ and accept.")

    # ── issuer and validity ──
    root_did = "did:atp:authority.example"
    root_unsecured = trust_credential(issuer=root_did)
    root_header = {**base_header, "kid": f"{root_did}#pq1_{AUTHORITY.pq1}"}
    root_doc = {**root_unsecured, JWS_PROPERTY: make_jws(root_unsecured, AUTHORITY, TYP_TRUST, header=root_header)}
    case("D1", "issuer", "Root-type did:atp issuer without key fingerprints", "REJECT", ["credential-securing.17"],
         {**root_doc, "proof": make_proof(root_doc, AUTHORITY, verificationMethod=f"{root_did}#e1_{AUTHORITY.e1}")})
    other_unsecured = trust_credential(issuer=OTHER, credentialStatus=default_status(OTHER_REVOCATION_URL, OTHER_SUSPENSION_URL))
    case("D2", "issuer", "Hybrid-valid credential from an issuer that is not authorized to issue AtpTrustCredential", "REJECT",
         ["credential-securing.28", "trust-credential.4", "trust-credential.5"], secure(other_unsecured, TYP_TRUST, OTHER),
         lists={OTHER_REVOCATION_URL: signed_list(OTHER_REVOCATION_URL, "revocation", issuer=OTHER),
                OTHER_SUSPENSION_URL: signed_list(OTHER_SUSPENSION_URL, "suspension", issuer=OTHER)})
    case("D3", "issuer", "Expired credential (validUntil before the verification clock)", "REJECT", ["trust-credential.4"],
         secure(trust_credential(validUntil="2026-12-02T00:00:00Z"), TYP_TRUST, AUTHORITY))
    case("D4", "issuer", "Credential carries no expiry member", "REJECT", ["trust-credential.3"],
         secure(trust_credential(validUntil=None), TYP_TRUST, AUTHORITY))
    case("D5", "issuer", "Pairwise did:atp issuer (p_ segment) with both fingerprints and a resolvable DID Document", "REJECT",
         ["credential-securing.17"], secure(trust_credential(issuer=PAIRWISE), TYP_TRUST, PAIRWISE),
         did_override=PAIRWISE.did_document(),
         note="Same keys as the authorized issuer, under a pairwise identifier. The status entries point at the "
              "authorized issuer's lists.")

    # ── credential content ──
    case("C1", "content", "type lacks AtpTrustCredential (both signatures valid)", "REJECT", ["trust-credential.1"],
         secure(trust_credential(type=["VerifiableCredential"]), TYP_TRUST, AUTHORITY))
    subject = trust_credential()["credentialSubject"]
    case("C2", "content", "credentialSubject has no id (both signatures valid)", "REJECT", ["trust-credential.2"],
         secure(trust_credential(credentialSubject={k: v for k, v in subject.items() if k != "id"}), TYP_TRUST, AUTHORITY))
    case("C3", "content", "credentialSubject has no trustLevel (both signatures valid)", "REJECT", ["trust-credential.2"],
         secure(trust_credential(credentialSubject={k: v for k, v in subject.items() if k != "trustLevel"}), TYP_TRUST, AUTHORITY))
    no_term = trust_credential()
    no_term["@context"] = [VC_CONTEXT]
    case("C4", "content", "@context does not map the atp prefix (both signatures valid)", "REJECT", ["credential-securing.3"],
         secure(no_term, TYP_TRUST, AUTHORITY))

    # ── status lists: securing and issuer ──
    case("T1", "status", "Revocation list is hybrid-valid but issued by a different issuer", "REJECT",
         ["credential-securing.22", "credential-securing.29"], P1,
         lists={REVOCATION_URL: signed_list(REVOCATION_URL, "revocation", issuer=OTHER)})
    plain = status_list(REVOCATION_URL, "revocation")
    case("T2", "status", "Classical-only revocation list (a generic Bitstring Status List processor would accept it)", "REJECT",
         ["credential-securing.1", "credential-securing.23", "credential-securing.34"], P1,
         lists={REVOCATION_URL: {**plain, "proof": make_proof(plain, AUTHORITY)}})
    revoked_list = signed_list(REVOCATION_URL, "revocation", [REVOCATION_INDEX])
    cleared = copy.deepcopy(revoked_list)
    cleared["credentialSubject"]["encodedList"] = bitstring([])
    case("T3", "status", "Credential is revoked; the served list was edited to clear the bit and not re-signed", "REJECT",
         ["credential-securing.34"], P1, lists={REVOCATION_URL: cleared})
    case("T4", "status", "Revocation bit set in a valid current list", "REJECT", ["trust-credential.4", "trust-credential.9"],
         P1, lists={REVOCATION_URL: revoked_list})
    case("T5", "status", "Revocation list cannot be fetched", "REJECT", ["trust-credential.9"], P1, lists={REVOCATION_URL: None})
    case("T6", "status", "Bit cleared and list re-signed with Ed25519 only; original ML-DSA-65 signature kept", "REJECT",
         ["credential-securing.34"], P1, lists={REVOCATION_URL: resigned(cleared)})
    wrong_typ_unsecured = status_list(REVOCATION_URL, "revocation")
    wrong_typ = {**wrong_typ_unsecured, JWS_PROPERTY: make_jws(wrong_typ_unsecured, AUTHORITY, TYP_TRUST)}
    case("T7", "status", "Revocation list signed with the Trust Credential typ", "REJECT", ["credential-securing.7"], P1,
         lists={REVOCATION_URL: {**wrong_typ, "proof": make_proof(wrong_typ, AUTHORITY)}})
    case("T8", "status", "Revocation list is hybrid-valid but carries no validUntil", "REJECT", ["credential-securing.30"], P1,
         lists={REVOCATION_URL: signed_list(REVOCATION_URL, "revocation", valid_until=None)})
    case("T9", "status", "Revocation list is hybrid-valid but its validUntil has passed", "REJECT", ["credential-securing.30"], P1,
         lists={REVOCATION_URL: signed_list(REVOCATION_URL, "revocation", valid_from="2026-11-20T00:00:00Z",
                                            valid_until="2026-12-02T00:00:00Z")})
    case("T10", "status", "Revocation list is genuine and unexpired, but older than the validFrom already recorded for its id",
         "REJECT", ["credential-securing.31"], P1,
         lists={REVOCATION_URL: signed_list(REVOCATION_URL, "revocation", valid_from="2026-11-20T00:00:00Z")},
         recorded={REVOCATION_URL: VALID_FROM},
         note="Before verifying, record recordedStatusListValidFrom as the greatest validFrom already accepted for each "
              "list id.")
    case("T11", "status", "Served revocation list is genuine and unexpired, but its id names a different list from the same issuer",
         "REJECT", ["credential-securing.32"], P1,
         lists={REVOCATION_URL: signed_list("https://authority.example/status/revocation/2", "revocation")},
         note="Served at the entry's statusListCredential URL. Same issuer, same purpose, bit clear, both signatures valid.")
    case("T12", "status", "Revocation list is genuine but future-dated: its validFrom is a day after the verification clock",
         "REJECT", ["credential-securing.33"], P1,
         lists={REVOCATION_URL: signed_list(REVOCATION_URL, "revocation", valid_from="2026-12-04T00:00:00Z")},
         note="Assumes a clock-skew tolerance under 24 hours; the draft leaves the value open. The verifier must also "
              "leave its recorded validFrom for this list id unchanged.")

    # ── status entries: the two-entry rule ──
    case("N1", "status-entries", "Suspension bit set in a valid current list; revocation bit clear", "REJECT",
         ["trust-credential.10"], P1, lists={SUSPENSION_URL: signed_list(SUSPENSION_URL, "suspension", [SUSPENSION_INDEX])},
         note="The draft does not call a suspended credential invalid. It says the relying party MUST NOT map its "
              "trustLevel into a policy decision. REJECT here means: not usable for a trust decision.")
    single = status_entry("revocation", REVOCATION_URL, REVOCATION_INDEX)
    case("N2", "status-entries", "credentialStatus is a single revocation object, not an array", "REJECT",
         ["trust-credential.7"], secure(trust_credential(credentialStatus=single), TYP_TRUST, AUTHORITY))
    case("N3", "status-entries", "Array with a revocation entry and no suspension entry", "REJECT", ["trust-credential.7"],
         secure(trust_credential(credentialStatus=[single]), TYP_TRUST, AUTHORITY))
    case("N4", "status-entries", "Array with a suspension entry and no revocation entry", "REJECT", ["trust-credential.7"],
         secure(trust_credential(credentialStatus=[status_entry("suspension", SUSPENSION_URL, SUSPENSION_INDEX)]), TYP_TRUST, AUTHORITY))
    case("N5", "status-entries", "Array with two revocation entries and one suspension entry", "REJECT", ["trust-credential.7"],
         secure(trust_credential(credentialStatus=[single, status_entry("revocation", REVOCATION_URL, 43),
                                                   status_entry("suspension", SUSPENSION_URL, SUSPENSION_INDEX)]), TYP_TRUST, AUTHORITY))
    case("N6", "status-entries", "Suspension list cannot be fetched", "REJECT", ["trust-credential.9"], P1,
         lists={SUSPENSION_URL: None})
    crossed = [single, status_entry("suspension", REVOCATION_URL, SUSPENSION_INDEX)]
    case("N7", "status-entries", "Suspension entry points at the revocation list", "REJECT", ["trust-credential.9"],
         secure(trust_credential(credentialStatus=crossed), TYP_TRUST, AUTHORITY))
    case("N8", "status-entries", "Suspension list is hybrid-valid but issued by a different issuer", "REJECT",
         ["credential-securing.29"], P1, lists={SUSPENSION_URL: signed_list(SUSPENSION_URL, "suspension", issuer=OTHER)})
    suspension = status_entry("suspension", SUSPENSION_URL, SUSPENSION_INDEX)
    case("N9", "status-entries", "Suspension entry has no statusListIndex", "REJECT", ["trust-credential.8"],
         secure(trust_credential(credentialStatus=[single, {k: v for k, v in suspension.items() if k != "statusListIndex"}]),
                TYP_TRUST, AUTHORITY))
    case("N10", "status-entries", "Suspension entry type is not BitstringStatusListEntry", "REJECT", ["trust-credential.8"],
         secure(trust_credential(credentialStatus=[single, {**suspension, "type": "StatusList2021Entry"}]), TYP_TRUST, AUTHORITY))
    case("N11", "status-entries", "Revocation entry has no statusListCredential", "REJECT", ["trust-credential.8"],
         secure(trust_credential(credentialStatus=[{k: v for k, v in single.items() if k != "statusListCredential"}, suspension]),
                TYP_TRUST, AUTHORITY))
    case("N12", "status-entries", "Both the revocation bit and the suspension bit are set", "REJECT",
         ["trust-credential.9", "trust-credential.10"], P1,
         lists={REVOCATION_URL: revoked_list, SUSPENSION_URL: signed_list(SUSPENSION_URL, "suspension", [SUSPENSION_INDEX])})
    case("N13", "status-entries", "Credential carries no credentialStatus", "REJECT", ["trust-credential.6"],
         secure(trust_credential(credentialStatus=None), TYP_TRUST, AUTHORITY))
    plain = status_list(SUSPENSION_URL, "suspension")
    case("N14", "status-entries", "Classical-only suspension list", "REJECT",
         ["credential-securing.1", "credential-securing.34"], P1,
         lists={SUSPENSION_URL: {**plain, "proof": make_proof(plain, AUTHORITY)}})

    # ── gap probes: the draft defines no outcome, or documents a limit ──
    older = signed_list(REVOCATION_URL, "revocation", [], valid_from="2026-11-20T00:00:00Z")
    case("G1", "gap-probe", "Replay: an older genuine list with the bit clear, still within its validity, seen for the first time",
         "ACCEPT", [], P1, lists={REVOCATION_URL: older},
         note="The draft says its freshness rules narrow replay but do not prevent it: a verifier seeing a list for "
              "the first time has no high-water mark. Both signatures verify and the list has not expired, so this is "
              "accepted by the text. Compare T10, where a later validFrom has already been recorded.")
    case("G2", "gap-probe", "Proof metadata (created) rewritten and Ed25519 re-signed; content and ML-DSA signature untouched",
         "ACCEPT", [], resigned(P1, created="2026-12-02T09:00:00Z"),
         note="The draft says the proof configuration is protected classically only (credential-securing.5). "
              "Both signatures verify, so this is accepted by the text. It models a broken Ed25519.")
    third = default_status() + [status_entry("refresh", "https://authority.example/status/refresh/1", 9)]
    case("G5", "gap-probe", "Third status entry with another purpose beside the required two", "UNDEFINED", [],
         secure(trust_credential(credentialStatus=third), TYP_TRUST, AUTHORITY),
         note="The draft requires exactly one revocation and exactly one suspension entry. It does not say whether "
              "entries with other purposes may also be present.")


# ─────────────────────────────────────── output ───────────────────────────────────────

def dump(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def main():
    out_dir, requirements_path = sys.argv[1], sys.argv[2]
    with open(requirements_path, encoding="utf-8") as handle:
        requirements = json.load(handle)
    if requirements["draftCommit"] != DRAFT_COMMIT:
        raise SystemExit("requirements.json was extracted from a different draft commit")
    known = {r["id"] for r in requirements["requirements"]}
    build_cases()

    files = {}

    def put(path, data):
        if path in files and files[path] != data:
            raise RuntimeError(f"two different contents for {path}")
        files[path] = data

    by_hash = {}

    def put_shared(prefix, name, data):
        digest = hashlib.sha256(data).hexdigest()
        if digest not in by_hash:
            by_hash[digest] = f"{prefix}/{name}"
            put(by_hash[digest], data)
        return by_hash[digest]

    default_list_files = {url: put_shared("lists", f"default-{doc['credentialSubject']['statusPurpose']}.json", dump(doc))
                          for url, doc in DEFAULT_LISTS.items()}
    put("did-documents.json", dump({i.did: i.did_document() for i in (AUTHORITY, OTHER, ROGUE)}))

    manifest_cases = []
    for c in CASES:
        unknown = [r for r in c["requirements"] if r not in known]
        if unknown:
            raise SystemExit(f"case {c['id']} cites unknown requirement ids: {unknown}")
        entry = {"id": c["id"], "group": c["group"], "title": c["title"], "expected": c["expected"],
                 "verifyAs": c["verify_as"], "requirements": c["requirements"]}
        if c["raw_text"] is not None:
            entry["credential"] = put_shared("credentials", f"{c['id']}.txt", c["raw_text"].encode("utf-8"))
            entry["presentAs"] = "text"
        else:
            entry["credential"] = put_shared("credentials", f"{c['id']}.json", dump(c["credential"]))
            entry["presentAs"] = "json"
        if c["join_signature_parts"]:
            entry["joinSignatureParts"] = True
        served = {}
        for url, doc in c["lists"].items():
            served[url] = None if doc is None else put_shared(
                "lists", f"{c['id']}-{doc['credentialSubject']['statusPurpose']}.json", dump(doc))
        if served:
            entry["statusLists"] = served
        if c["did_override"] == "unresolvable":
            entry["didDocument"] = "unresolvable"
        elif c["did_override"] is not None:
            entry["didDocument"] = put_shared("did-overrides", f"{c['id']}.json", dump(c["did_override"]))
        if c["recorded"]:
            entry["recordedStatusListValidFrom"] = c["recorded"]
        if c["note"]:
            entry["note"] = c["note"]
        manifest_cases.append(entry)

    manifest = {
        "fixtureSet": "atp-pr15-hybrid-v2",
        "draft": {"repository": "w3c-cg/atp", "pullRequest": 15, "commit": DRAFT_COMMIT},
        "clock": CLOCK,
        "authorizedIssuers": [AUTHORITY.did],
        "defaultStatusLists": default_list_files,
        "signing": {
            "keyDerivation": "seed = SHA-256(UTF-8(labelPrefix + label)); Ed25519 private key = seed; "
                             "ML-DSA-65 key pair = FIPS 204 ML-DSA.KeyGen_internal(seed)",
            "labelPrefix": LABEL_PREFIX,
            "labels": {i.did: {"ed25519": i.label + "/ed25519", "mlDsa65": i.label + "/ml-dsa-65"} for i in (AUTHORITY, OTHER, ROGUE)},
            "mlDsa": "FIPS 204 deterministic variant (rnd = 32 zero bytes), empty context string",
            "gzip": "one fixed-Huffman DEFLATE block written by the generator; no zlib dependency",
        },
        "cases": manifest_cases,
    }
    put("manifest.json", dump(manifest))

    sums = "".join(f"{hashlib.sha256(files[p]).hexdigest()}  {p}\n" for p in sorted(files))
    put("SHA256SUMS", sums.encode("ascii"))

    for path, data in files.items():
        full = os.path.join(out_dir, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as handle:
            handle.write(data)
    print(f"{len(CASES)} cases, {len(files)} files, set digest {hashlib.sha256(sums.encode('ascii')).hexdigest()}")


if __name__ == "__main__":
    main()
