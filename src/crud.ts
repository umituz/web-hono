import { Hono } from 'hono';
import { and, asc, desc, eq, getTableColumns, inArray, isNull } from 'drizzle-orm';
import { createDb } from '@umituz/web-database';
import type { Db } from '@umituz/web-database';
import type { Context } from 'hono';
import type { SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { normalizeRow, patchTypeErrors, pickPatch, stampSoftDelete, stampUpdate, uid } from './lib';
import { maskRow, maskRows, patchViolations } from './permissions';
import type { FieldMatrix } from './permissions';
import type { ApiEnv } from './env';

type RequestContext = Context<{ Bindings: ApiEnv }>;
function defaultDb(c: RequestContext) {
  return createDb(c.env.DATABASE_URL);
}
export type CrudDb = Pick<Db, 'select' | 'insert' | 'update' | 'delete'> & {
  batch?: Db['batch'];
};
export type CrudDbFactory = (c: RequestContext) => CrudDb;

export type CrudTable = PgTable & { id: PgColumn; deletedAt: PgColumn };

export type OrderSpec = { col: PgColumn; dir?: 'asc' | 'desc' };

export interface CreateSpec {
  schema: z.ZodType;
  prefix: string;
  defaults?: (c: RequestContext) => Record<string, unknown>;
  pre?: (c: RequestContext, body: Record<string, unknown>) => Promise<Response | void>;
}

export interface ThroughSpec {
  column: PgColumn;
  table: PgTable & { id: PgColumn };
  farmColumn: PgColumn;
}

export interface OrgScopeSpec {
  column?: PgColumn;
  farmColumn?: PgColumn;
  through?: ThroughSpec;
  farms?: PgTable & { id: PgColumn; orgId: PgColumn };
  resolve: (c: RequestContext) => Promise<string | null | undefined>;
}

export interface AuthSpec {
  resolve: (c: RequestContext) => Promise<string | null | undefined>;
}

export interface ListSpec {
  path: string;
  table: PgTable & { deletedAt?: PgColumn };
  orderBy?: OrderSpec | ReadonlyArray<OrderSpec>;
  db?: CrudDbFactory;
  orgScope?: OrgScopeSpec;
}

export interface PolicyViolationArgs {
  c: RequestContext;
  /** Patch keys the role may not write. */
  fields: readonly string[];
}

export interface PolicySpec {
  /** The host's field matrix — enforcement reads it, never a copy. */
  matrix: FieldMatrix;
  /** Matrix entity key for this table's rows. */
  entity: string;
  /** Session role for the request (null = anonymous → strictest). */
  roleOf: (c: RequestContext) => string | null | undefined;
  /** Fires when a write touches fields the role can't write — the host
   *  writes its own permission-violation audit row here. Never gates
   *  the refusal itself. */
  onViolation?: (args: PolicyViolationArgs) => Promise<void> | void;
}

export interface CrudSpec extends ListSpec {
  table: CrudTable;
  label: string;
  create?: CreateSpec;
  remove?: boolean;
  auth?: AuthSpec;
  /** Field-level read masking + write gating (roles read/writes via
   *  the matrix; most-restricted default for unlisted fields). */
  policy?: PolicySpec;
}

const MAX_LIST_LIMIT = 500;

function assertOrgScope(scope: OrgScopeSpec): void {
  const modes = [scope.column, scope.farmColumn, scope.through].filter(Boolean).length;
  if (modes > 1) throw new Error('orgScope: pass exactly one of column, farmColumn or through');
  if (modes === 0) throw new Error('orgScope: column, farmColumn or through is required');
  if ((scope.farmColumn || scope.through) && !scope.farms) throw new Error('orgScope: farms table is required with farmColumn/through');
}

function orgScopeCondition(scope: OrgScopeSpec, db: CrudDb, orgId: string): SQL {
  if (scope.column) return eq(scope.column, orgId) as SQL;
  const farms = scope.farms!;
  const orgFarmIds = db.select({ id: farms.id }).from(farms).where(eq(farms.orgId, orgId));
  if (scope.through) {
    const t = scope.through;
    return inArray(
      t.column,
      db.select({ id: t.table.id }).from(t.table).where(inArray(t.farmColumn, orgFarmIds)),
    ) as SQL;
  }
  return inArray(scope.farmColumn!, orgFarmIds) as SQL;
}

function scopeColumnKeys(spec: ListSpec, scope: OrgScopeSpec): string[] {
  const cols = getTableColumns(spec.table) as unknown as Record<string, PgColumn>;
  const targets = new Set([scope.column, scope.farmColumn, scope.through?.column].filter(Boolean) as PgColumn[]);
  return Object.keys(cols).filter((k) => cols[k] !== undefined && targets.has(cols[k]!));
}

async function resolveScopedOrg(spec: ListSpec, c: RequestContext): Promise<string | null | undefined> {
  if (spec.orgScope) assertOrgScope(spec.orgScope);
  return spec.orgScope?.resolve(c);
}

async function requireWriteAuth(spec: CrudSpec, c: RequestContext): Promise<Response | void> {
  if (spec.orgScope || !spec.auth) return;
  const who = await spec.auth.resolve(c);
  if (!who) return c.json({ error: 'Sign in to write to this resource' }, 401);
}

function orgColumnKey(spec: ListSpec, column: PgColumn): string | undefined {
  const cols = getTableColumns(spec.table) as unknown as Record<string, PgColumn>;
  return Object.keys(cols).find((k) => cols[k] === column);
}

export function listRoutes(spec: ListSpec): Hono<{ Bindings: ApiEnv }> {
  const { path, table, orderBy } = spec;
  const getDb = spec.db ?? defaultDb;
  const router = new Hono<{ Bindings: ApiEnv }>();

  router.get(path, async (c) => {
    const db = getDb(c);
    const hasDeletedAt = 'deletedAt' in table && Boolean((table as { deletedAt?: PgColumn }).deletedAt);
    const conds: SQL[] = hasDeletedAt ? [isNull((table as unknown as { deletedAt: PgColumn }).deletedAt) as SQL] : [];
    if (spec.orgScope) {
      const orgId = await resolveScopedOrg(spec, c);
      if (!orgId) return c.json({ error: 'Sign in to an organization to list this resource' }, 401);
      conds.push(orgScopeCondition(spec.orgScope, db, orgId));
    }
    const q = db.select().from(table).where(conds.length === 1 ? conds[0] : and(...conds)).$dynamic();
    const orders = orderBy === undefined ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
    if (orders.length > 0) q.orderBy(...orders.map((o) => (o.dir === 'desc' ? desc(o.col) : asc(o.col))));
    return c.json(await q);
  });

  return router;
}

export function crudRoutes(spec: CrudSpec): Hono<{ Bindings: ApiEnv }> {
  const { path, table, label, orderBy } = spec;
  const getDb = spec.db ?? defaultDb;
  const router = new Hono<{ Bindings: ApiEnv }>();

  router.get(path, async (c) => {
    const db = getDb(c);
    const hasDeletedAt = 'deletedAt' in table && Boolean((table as { deletedAt?: PgColumn }).deletedAt);
    const conds: SQL[] = hasDeletedAt ? [isNull((table as unknown as { deletedAt: PgColumn }).deletedAt) as SQL] : [];
    if (spec.orgScope) {
      const orgId = await resolveScopedOrg(spec, c);
      if (!orgId) return c.json({ error: 'Sign in to an organization to list this resource' }, 401);
      conds.push(orgScopeCondition(spec.orgScope, db, orgId));
    }
    const q = db.select().from(table).where(conds.length === 1 ? conds[0] : and(...conds)).$dynamic();

    const orderExprs: SQL[] = [];
    const orderParam = c.req.query('order');
    if (orderParam !== undefined) {
      const wantDesc = orderParam.startsWith('-');
      const name = orderParam.slice(wantDesc ? 1 : 0);
      const found = (getTableColumns(table) as unknown as Record<string, PgColumn>)[name];
      if (!found) return c.json({ error: 'Invalid order column' }, 400);
      orderExprs.push(wantDesc ? desc(found) : asc(found));
    } else if (orderBy) {
      const orders = Array.isArray(orderBy) ? orderBy : [orderBy];
      orderExprs.push(...orders.map((o) => (o.dir === 'desc' ? desc(o.col) : asc(o.col))));
    }
    const idColumn = (getTableColumns(table) as unknown as Record<string, PgColumn>).id;
    if (idColumn) orderExprs.push(asc(idColumn));
    if (orderExprs.length > 0) q.orderBy(...orderExprs);

    const limitParam = c.req.query('limit');
    if (limitParam !== undefined) {
      const n = Number(limitParam);
      if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_LIMIT) return c.json({ error: 'Invalid limit' }, 400);
      q.limit(n);
    }
    const offsetParam = c.req.query('offset');
    if (offsetParam !== undefined) {
      const n = Number(offsetParam);
      if (!Number.isInteger(n) || n < 0) return c.json({ error: 'Invalid offset' }, 400);
      q.offset(n);
    }

    const rows = await q;
    if (spec.policy) {
      const role = spec.policy.roleOf(c);
      return c.json(maskRows(spec.policy.matrix, spec.policy.entity, rows as Record<string, unknown>[], role));
    }
    return c.json(rows);
  });

  router.patch(`${path}/:id`, async (c) => {
    const gate = await requireWriteAuth(spec, c);
    if (gate) return gate;
    const raw = await c.req.json().catch(() => undefined);
    if (raw === undefined) return c.json({ error: 'Malformed JSON in request body' }, 400);
    const patch = pickPatch(table, raw);
    if (!patch) return c.json({ error: 'No updatable fields' }, 400);
    const typeDetails = patchTypeErrors(table, patch);
    if (typeDetails) return c.json({ error: 'Invalid field types', details: typeDetails }, 400);
    if (spec.policy) {
      const role = spec.policy.roleOf(c);
      const violation = patchViolations(spec.policy.matrix, spec.policy.entity, patch as Record<string, unknown>, role);
      if (violation.fields.length > 0) {
        if (spec.policy.onViolation) await spec.policy.onViolation({ c, fields: violation.fields });
        return c.json({ error: 'These fields are read-only for your role', details: { fields: violation.fields } }, 403);
      }
    }
    const db = getDb(c);
    const conds: SQL[] = [eq(table.id, c.req.param('id')), isNull(table.deletedAt) as SQL];
    if (spec.orgScope) {
      const orgId = await resolveScopedOrg(spec, c);
      if (!orgId) return c.json({ error: 'Sign in to an organization to update this resource' }, 401);
      conds.push(orgScopeCondition(spec.orgScope, db, orgId));
      for (const key of scopeColumnKeys(spec, spec.orgScope)) delete (patch as Record<string, unknown>)[key];
    }
    const [row] = await db
      .update(table)
      .set({ ...patch, ...stampUpdate(table) } as never)
      .where(conds.length === 1 ? conds[0] : and(...conds))
      .returning();
    if (!row) return c.json({ error: `${label} not found` }, 404);
    if (spec.policy) {
      const role = spec.policy.roleOf(c);
      return c.json(maskRow(spec.policy.matrix, spec.policy.entity, row as Record<string, unknown>, role));
    }
    return c.json(row);
  });

  if (spec.create) {
    const { schema, prefix, defaults, pre } = spec.create;
    router.post(path, async (c) => {
      const gate = await requireWriteAuth(spec, c);
      if (gate) return gate;
      const raw = await c.req.json().catch(() => undefined);
      if (raw === undefined || typeof raw !== 'object' || raw === null) {
        return c.json({ error: 'Malformed JSON in request body' }, 400);
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: 'Invalid request body', details: parsed.error.flatten().fieldErrors }, 400);
      }
      const body = normalizeRow(table, parsed.data as Record<string, unknown>);
      if (spec.policy) {
        /* Listed fields the role cannot WRITE cannot enter through the
         * create lane either — the same field-level refusal PATCH uses
         * (read ⊆ write holds on every generic lane, not just updates).
         * The refusal names the fields so a client never wonders. */
        const violation = patchViolations(spec.policy.matrix, spec.policy.entity, body, spec.policy.roleOf(c));
        if (violation.fields.length > 0) {
          const { onViolation } = spec.policy;
          if (onViolation) {
            await onViolation({ c, fields: violation.fields });
          }
          return c.json({ error: 'These fields are read-only for your role', details: { fields: violation.fields } }, 403);
        }
      }
      if (pre) {
        const gate = await pre(c, body);
        if (gate) return gate;
      }
      const db = getDb(c);
      const stamped: Record<string, unknown> = {};
      if (spec.orgScope) {
        const orgId = await resolveScopedOrg(spec, c);
        if (!orgId) return c.json({ error: 'Sign in to an organization to create this resource' }, 401);
        const scope = spec.orgScope;
        if (scope.column) {
          const key = orgColumnKey(spec, scope.column);
          if (key) stamped[key] = orgId;
        } else if (scope.through) {
          const t = scope.through;
          const key = orgColumnKey(spec, t.column);
          const parentId = key ? (body[key] as string | undefined) : undefined;
          if (parentId) {
            const farms = scope.farms!;
            const [parent] = await db
              .select({ farm: t.farmColumn })
              .from(t.table)
              .where(eq(t.table.id, parentId))
              .limit(1);
            if (!parent) return c.json({ error: 'Linked record not found' }, 400);
            const [farm] = await db
              .select({ id: farms.id })
              .from(farms)
              .where(and(eq(farms.id, parent.farm), eq(farms.orgId, orgId)))
              .limit(1);
            if (!farm) return c.json({ error: 'Linked record belongs to another organization' }, 400);
          }
        } else {
          const key = orgColumnKey(spec, scope.farmColumn!);
          const farmId = key ? (body[key] as string | undefined) : undefined;
          if (farmId) {
            const farms = scope.farms!;
            const [farm] = await db
              .select({ id: farms.id })
              .from(farms)
              .where(and(eq(farms.id, farmId), eq(farms.orgId, orgId)))
              .limit(1);
            if (!farm) return c.json({ error: 'Farm is not in your organization' }, 400);
          }
        }
      }
      const [row] = await db
        .insert(table)
        .values({ ...defaults?.(c), ...body, ...stamped, id: uid(prefix) } as never)
        .returning();
      if (spec.policy) {
        const role = spec.policy.roleOf(c);
        return c.json(maskRow(spec.policy.matrix, spec.policy.entity, row as Record<string, unknown>, role), 201);
      }
      return c.json(row, 201);
    });
  }

  if (spec.remove) {
    router.delete(`${path}/:id`, async (c) => {
      const gate = await requireWriteAuth(spec, c);
      if (gate) return gate;
      const db = getDb(c);
      const conds: SQL[] = [eq(table.id, c.req.param('id')), isNull(table.deletedAt) as SQL];
      if (spec.orgScope) {
        const orgId = await resolveScopedOrg(spec, c);
        if (!orgId) return c.json({ error: 'Sign in to an organization to delete this resource' }, 401);
        conds.push(orgScopeCondition(spec.orgScope, db, orgId));
      }
      const [row] = await db
        .update(table)
        .set({ ...stampSoftDelete(table), ...stampUpdate(table) } as never)
        .where(conds.length === 1 ? conds[0] : and(...conds))
        .returning({ id: table.id });
      return row ? c.json({ ok: true }) : c.json({ error: `${label} not found` }, 404);
    });
  }

  return router;
}
