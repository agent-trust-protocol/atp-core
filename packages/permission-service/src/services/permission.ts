import { PermissionGrant, PermissionRequest, PermissionCheck, PermissionResult, CapabilityToken, TokenValidationResult, PolicyRule, Scope } from '../models/permission.js';
import { TokenService } from './token.js';
import { StorageService } from './storage.js';
import { PolicyEngine } from './policy.js';
import { randomUUID } from 'crypto';

export class PermissionService {
  private tokenService: TokenService;
  private policyEngine: PolicyEngine;

  constructor(private storage: StorageService, secretKey: string) {
    this.tokenService = new TokenService(secretKey);
    this.policyEngine = new PolicyEngine();
  }

  async grantPermission(request: PermissionRequest): Promise<PermissionResult> {
    const grantId = randomUUID();
    const now = Date.now();
    
    const grant: PermissionGrant = {
      id: grantId,
      grantor: request.grantor,
      grantee: request.grantee,
      scopes: request.scopes,
      resource: request.resource,
      conditions: request.conditions,
      expiresAt: request.expiresAt,
      createdAt: now,
    };

    await this.storage.storeGrant(grant);

    const token = await this.tokenService.createCapabilityToken({
      id: randomUUID(),
      grantId,
      issuer: request.grantor,
      subject: request.grantee,
      audience: 'atp:services',
      scopes: request.scopes,
      resource: request.resource,
      conditions: request.conditions,
      issuedAt: now,
      expiresAt: request.expiresAt || (now + (24 * 60 * 60 * 1000)), // 24 hours default
    });

    return {
      allowed: true,
      token,
      expiresAt: request.expiresAt,
      grantId,
    };
  }

  async checkPermission(check: PermissionCheck): Promise<PermissionResult> {
    const grants = await this.storage.getGrantsForSubject(check.subject);
    const activeGrants = grants.filter(g => 
      g.revokedAt === undefined && 
      (!g.expiresAt || g.expiresAt > Date.now())
    );

    for (const grant of activeGrants) {
      if (this.scopeMatches(check.action, grant.scopes)) {
        if (grant.resource && check.resource && grant.resource !== check.resource) {
          continue;
        }

        const policyCheck = await this.policyEngine.evaluate({
          subject: check.subject,
          action: check.action,
          resource: check.resource,
          grant,
          context: check.context,
        });

        if (policyCheck.allowed) {
          return {
            allowed: true,
            reason: `Permission granted via grant ${grant.id}`,
          };
        }
      }
    }

    return {
      allowed: false,
      reason: 'No matching permission found',
    };
  }

  /**
   * A capability token is only as good as the grant behind it. The signature
   * and expiry are checked first, then the grant is looked up, so a revoked or
   * expired grant ends its token at once instead of when the token expires.
   * Tokens that name no grant (issued before grants were linked) are refused:
   * nothing could revoke them.
   */
  async validateToken(token: string): Promise<TokenValidationResult> {
    const result = await this.tokenService.validateCapabilityToken(token);
    if (!result.valid || !result.payload) {
      return result;
    }

    const { grantId, subject } = result.payload;
    if (!grantId) {
      return { valid: false, error: 'Token is not linked to a grant' };
    }

    let grant: PermissionGrant | null;
    try {
      grant = await this.storage.getGrant(grantId);
    } catch {
      return { valid: false, error: 'Grant lookup failed' };
    }
    if (!grant) {
      return { valid: false, error: 'Grant not found' };
    }
    if (grant.revokedAt !== undefined) {
      return { valid: false, error: 'Grant revoked' };
    }
    if (grant.expiresAt !== undefined && grant.expiresAt <= Date.now()) {
      return { valid: false, error: 'Grant expired' };
    }
    if (grant.grantee !== subject) {
      return { valid: false, error: 'Token subject does not match grant' };
    }

    return result;
  }

  async revokePermission(grantId: string, revoker: string): Promise<void> {
    const grant = await this.storage.getGrant(grantId);
    if (!grant) {
      throw new Error('Grant not found');
    }

    if (grant.grantor !== revoker && grant.grantee !== revoker) {
      throw new Error('Only grantor or grantee can revoke permission');
    }

    await this.storage.revokeGrant(grantId);
  }

  async listPermissions(subject: string): Promise<PermissionGrant[]> {
    return await this.storage.getGrantsForSubject(subject);
  }

  async addPolicyRule(rule: PolicyRule): Promise<void> {
    await this.storage.storePolicyRule(rule);
    this.policyEngine.addRule(rule);
  }

  async removePolicyRule(ruleId: string): Promise<void> {
    await this.storage.removePolicyRule(ruleId);
    this.policyEngine.removeRule(ruleId);
  }

  async listPolicyRules(): Promise<PolicyRule[]> {
    return await this.storage.listPolicyRules();
  }

  private scopeMatches(requestedScope: Scope, grantedScopes: Scope[]): boolean {
    if (grantedScopes.includes(requestedScope)) {
      return true;
    }

    if (grantedScopes.includes('admin')) {
      return true;
    }

    const [requestedNS, requestedAction] = requestedScope.split(':');
    if (requestedNS && requestedAction) {
      const wildcardScope = `${requestedNS}:*` as Scope;
      if (grantedScopes.includes(wildcardScope)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Load the stored policy rules into the engine. A row with no condition can
   * never match (the rows scripts/db/init-db.sql seeds are in that shape), so
   * it is skipped and named in the summary instead of being loaded silently.
   */
  async loadPolicyRules(): Promise<PolicyLoadSummary> {
    const rules = await this.storage.listPolicyRules();
    const summary: PolicyLoadSummary = { loaded: 0, allowRules: 0, skipped: [] };
    for (const rule of rules) {
      if (typeof rule.condition !== 'string' || rule.condition.trim() === '') {
        summary.skipped.push(rule.id);
        continue;
      }
      this.policyEngine.addRule(rule);
      summary.loaded++;
      if (rule.active && rule.effect === 'allow') {
        summary.allowRules++;
      }
    }
    return summary;
  }
}

export interface PolicyLoadSummary {
  /** Rules handed to the policy engine. */
  loaded: number;
  /** Of those, the active rules whose effect is allow. */
  allowRules: number;
  /** Ids of stored rows skipped because they have no condition. */
  skipped: string[];
}

/**
 * What to tell the operator after loading rules, or null if there is nothing
 * to say. The service denies by default: with no active allow rule every
 * /perm/check is denied, which is easy to mistake for a broken install.
 */
export function noAllowRuleWarning(summary: PolicyLoadSummary): string | null {
  const lines: string[] = [];
  if (summary.allowRules === 0) {
    lines.push(
      'No active allow rule is loaded, so every /perm/check request will be denied (default deny). ' +
      'A grant alone is not enough: add an allow rule with POST /perm/policy/rules, for example ' +
      '{"id":"allow-granted","name":"Allow granted actions","condition":"true","effect":"allow","priority":1,"active":true}.'
    );
  }
  if (summary.skipped.length > 0) {
    lines.push(
      `Skipped ${summary.skipped.length} stored policy row(s) that have no condition and can never match: ` +
      `${summary.skipped.join(', ')}.`
    );
  }
  return lines.length > 0 ? lines.join(' ') : null;
}