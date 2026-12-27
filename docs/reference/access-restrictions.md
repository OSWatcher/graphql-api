# Access Restrictions Reference

This document catalogs all access control and data filtering mechanisms implemented in the OSWatcher GraphQL API. Use this as a reference when implementing new restrictions or understanding existing security controls.

## Overview

The API is public and read-only, and every stored value is readable. What it restricts is
abuse: see the [summary table](#summary-table).

---

## Design Patterns for Future Restrictions

When implementing new access restrictions, follow these established patterns:

### 1. Choose the Right Layer

| Layer | Use Case | Example |
|-------|----------|---------|
| **GraphQL Schema** | Prevent queries entirely | There is no mutation |
| **Resolver Level** | Context-based access control | Check `jwt.permissions` in custom resolvers |
| **Resolver Level** | Data redaction/masking | `Catalog.props`, which every returned property goes through |
| **REST Endpoint** | Resource-level authorization | Per-resource checks before serving a download |

### 2. Fail-Safe Principle

**Always default to the most restrictive behavior on errors:**

```typescript
// Good: Default to restricted
try {
  return checkPermission();
} catch (error) {
  console.error('Permission check failed:', error);
  return false;  // Deny access
}

// Bad: Default to permissive
try {
  return checkPermission();
} catch (error) {
  return true;  // Allow access - DANGEROUS!
}
```

### 3. Configuration Pattern

**Use environment variables for restriction configuration:**

```typescript
// 1. Define in cleanEnv() validation
const env = cleanEnv(process.env, {
  MY_RESTRICTION_ENABLED: bool({ default: true }),
  MY_RESTRICTION_LIST: str({ default: "item1,item2,item3" }),
});

// 2. Parse configuration
const restrictedItems = env.MY_RESTRICTION_LIST.split(',').map(s => s.trim());

// 3. Document in README.md
```

### 4. Logging Pattern

**Log all access control decisions:**

```typescript
if (isRestricted) {
  console.warn(`Access denied: ${resource} for ${userId || 'anonymous'}`);
  return 403;
}

console.log(`Access granted: ${resource} for ${userId || 'anonymous'}`);
```

### 5. Documentation Pattern

**Document restrictions in multiple places:**

1. **Code comments** - Implementation details
2. **docs/reference/** - Technical specifications (this document)
3. **docs/explanation/** - Design rationale and deep dives
4. **docs/how-to/** - Configuration and troubleshooting
5. **README.md** - Environment variables

### 6. Testing Pattern

**Test both positive and negative cases:**

```typescript
describe('Access Restriction', () => {
  it('should block restricted resources', async () => {
    const result = await checkAccess(restrictedResource);
    expect(result).toBe(false);
  });

  it('should allow unrestricted resources', async () => {
    const result = await checkAccess(allowedResource);
    expect(result).toBe(true);
  });

  it('should default to restricted on error', async () => {
    mockDatabase.mockRejectedValue(new Error('DB error'));
    const result = await checkAccess(anyResource);
    expect(result).toBe(false);  // Fail-safe
  });
});
```

---

## Future Considerations

### Potential Future Restrictions

1. **Symbol Blob Access Control**
   - Allow PDB symbols (debugging info) separately from executables
   - Different restrictions for filesystem vs. symbol blobs

2. **Role-Based Access Control (RBAC)**
   - Would require reintroducing an identity provider, removed when the project
     went fully open source

3. **Rate Limiting Per User**
   - Higher limits for authenticated users
   - Track usage in database for quota management

4. **Audit Logging**
   - Log all download attempts with user ID, timestamp, result
   - Store in separate audit database or log aggregation service

5. **Temporary Access Tokens**
   - Generate time-limited signed URLs for blob downloads
   - Implement token-based authorization instead of real-time checks

6. **Content-Type Restrictions**
   - Allow text files, block binaries
   - Filter by MIME type or file extension

7. **Geographic Restrictions**
   - Block access from certain countries/regions
   - Use IP geolocation for enforcement

### Migration Path

When adding new restrictions:

1. **Design Phase**
   - Document design decision in `docs/explanation/`
   - Follow patterns from this document

2. **Implementation Phase**
   - Add configuration to `.env` and README.md
   - Implement with fail-safe defaults
   - Add comprehensive logging

3. **Testing Phase**
   - Write unit tests for restriction logic
   - Test fail-safe behavior
   - Test configuration edge cases

4. **Documentation Phase**
   - Update this reference document
   - Create how-to guide if complex
   - Update API reference docs

5. **Deployment Phase**
   - Deploy with restriction disabled (or permissive)
   - Monitor logs for unexpected behavior
   - Enable gradually if possible

---

## Summary Table

| Restriction | Type | Scope | Fail-Safe | Configurable | Status |
|------------|------|-------|-----------|--------------|--------|
| Query Complexity | GraphQL Validation | All GraphQL queries | Block (error) | Hardcoded (100 fields) | Active |
| Rate Limiting | Middleware | All endpoints | Block (429) | Hardcoded (100/min) | Active |
| Result Set Limits | GraphQL Schema | All paginated queries | Block (error) over 5000 | Hardcoded (`src/resources/page.ts`) | Active |
| Mutations | GraphQL Schema | Write operations | Block (none exists) | None | Active |
| CORS | Middleware | All endpoints | Allow any origin | None | Open by design (no credentials are ever sent) |

---

## Related Documentation

- [Blob Download API](./blob-api.md) - Complete REST API specification
- [Security and Performance](./security-and-performance.md) - Overall security architecture (if exists)

---

## Changelog

| Date | Change | Author |
|------|--------|--------|
| 2025-12-08 | Initial documentation of blob authorization and registry filtering | Claude Code |
| 2026-08-11 | Removed auth-gated feature restrictions (registry value hiding, recursive diff block, HISTORY_WITH_UPDATES block, date-based diff limit) ahead of open-source release — these gated features purely on JWT presence with no technical or legal basis, unlike blob download authorization and sensitive-value redaction, which remain | Claude Code |
| 2026-08-11 | Disabled (commented out, not deleted) blob download authorization and sensitive registry value redaction by default — self-hosted OSS deployments get full functionality out of the box; both can be re-enabled by uncommenting the marked blocks in `src/rest-routes.ts` and `src/index.ts` | Claude Code |
| 2026-09-08 | Removed blob download authorization entirely (`src/blob-authorization.ts`, `CHECK_BLOB_RESTRICTED_QUERY`, `RESTRICTED_BRANCH_NAME`, and the commented-out enforcement block). It gated only Windows binaries, which are not in the public corpus; git history keeps the implementation. Sensitive registry value redaction is unaffected. | Claude Code |
| 2026-12-27 | Removed sensitive registry value redaction with the typed schema whose responses it recognized. It had been disabled since 2026-08-11; git history keeps the implementation. | Claude Code |
