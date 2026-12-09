import { z } from "zod";
import type { AuthContext } from "./auth";
import { invalid, newId, notFound, type ControlEnv } from "./http";
import {
  LabelDocumentSchema,
  LabelStandardSchema,
  lintLabelDocument,
  type LabelDocument,
} from "./label-schema";

interface TemplateRow {
  template_id: string;
  org_id: string;
  name: string;
  standard: string;
  dsl_json: string;
  version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

const TemplateStandardSchema = z.union([LabelStandardSchema, z.literal("custom")]);
const NameSchema = z.string().trim().min(1).max(120);

/**
 * `dsl_json` as clients send it: the `LabelDocument` serialized to a JSON
 * string (what the SDK and dashboard post) or the object itself.
 */
const DslJsonSchema = z.preprocess((value, ctx) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "dsl_json is not valid JSON" });
    return z.NEVER;
  }
}, LabelDocumentSchema);

// The label may be given as `dsl_json` or as a `document` object, not both.
const oneLabel = (body: { dsl_json?: unknown; document?: unknown }) =>
  body.dsl_json === undefined || body.document === undefined;
const ONE_LABEL = { message: "Send either dsl_json or document, not both." };

export const CreateTemplateSchema = z
  .object({
    name: NameSchema,
    standard: TemplateStandardSchema.default("custom"),
    dsl_json: DslJsonSchema.optional(),
    document: LabelDocumentSchema.optional(),
  })
  .strict()
  .refine(oneLabel, ONE_LABEL)
  .refine((body) => body.dsl_json !== undefined || body.document !== undefined, {
    message: "A label is required: send dsl_json or document.",
  });

export const UpdateTemplateSchema = z
  .object({
    name: NameSchema.optional(),
    standard: TemplateStandardSchema.optional(),
    dsl_json: DslJsonSchema.optional(),
    document: LabelDocumentSchema.optional(),
  })
  .strict()
  .refine(oneLabel, ONE_LABEL)
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "Provide at least one of name, standard, dsl_json or document.",
  });

/** Carries the label both as stored (`dsl_json`) and parsed (`document`). */
function serialize(row: TemplateRow) {
  return {
    template_id: row.template_id,
    org_id: row.org_id,
    name: row.name,
    standard: row.standard,
    dsl_json: row.dsl_json,
    document: JSON.parse(row.dsl_json) as LabelDocument,
    version: row.version,
    created_at_ms: row.created_at_ms,
    updated_at_ms: row.updated_at_ms,
  };
}

/** Rejects documents the agent could never print; returns advisory warnings. */
function checkDocument(document: LabelDocument): string[] {
  const lint = lintLabelDocument(document);
  if (lint.errors.length > 0) {
    throw invalid("The label document would not compile.", { issues: lint.errors });
  }
  return lint.warnings;
}

// Every query is keyed by (template_id, org_id): another tenant's template is
// simply "not found".
async function getOwned(env: ControlEnv, auth: AuthContext, templateId: string): Promise<TemplateRow> {
  const row = await env.DB.prepare(
    "SELECT * FROM label_templates WHERE template_id = ? AND org_id = ?",
  )
    .bind(templateId, auth.orgId)
    .first<TemplateRow>();
  if (!row) throw notFound("Template", "template_not_found");
  return row;
}

export async function handleListTemplates(env: ControlEnv, auth: AuthContext) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM label_templates WHERE org_id = ? ORDER BY updated_at_ms DESC, template_id LIMIT 200",
  )
    .bind(auth.orgId)
    .all<TemplateRow>();
  return { templates: results.map(serialize) };
}

export async function handleGetTemplate(env: ControlEnv, auth: AuthContext, templateId: string) {
  return { template: serialize(await getOwned(env, auth, templateId)) };
}

export async function handleCreateTemplate(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof CreateTemplateSchema>,
) {
  const document = (body.dsl_json ?? body.document)!;
  const warnings = checkDocument(document);
  const now = Date.now();
  const row: TemplateRow = {
    template_id: newId("tpl"),
    org_id: auth.orgId,
    name: body.name,
    standard: body.standard,
    dsl_json: JSON.stringify(document),
    version: 1,
    created_at_ms: now,
    updated_at_ms: now,
  };
  await env.DB.prepare(
    `INSERT INTO label_templates (template_id, org_id, name, standard, dsl_json, version, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(row.template_id, row.org_id, row.name, row.standard, row.dsl_json, now, now)
    .run();
  return { template: serialize(row), warnings };
}

export async function handleUpdateTemplate(
  env: ControlEnv,
  auth: AuthContext,
  templateId: string,
  body: z.infer<typeof UpdateTemplateSchema>,
) {
  const document = body.dsl_json ?? body.document;
  const warnings = document ? checkDocument(document) : [];
  // One atomic statement, so concurrent edits each get a distinct version.
  const row = await env.DB.prepare(
    `UPDATE label_templates
       SET name = COALESCE(?, name), standard = COALESCE(?, standard), dsl_json = COALESCE(?, dsl_json),
           version = version + 1, updated_at_ms = ?
     WHERE template_id = ? AND org_id = ?
     RETURNING *`,
  )
    .bind(
      body.name ?? null,
      body.standard ?? null,
      document ? JSON.stringify(document) : null,
      Date.now(),
      templateId,
      auth.orgId,
    )
    .first<TemplateRow>();
  if (!row) throw notFound("Template", "template_not_found");
  return { template: serialize(row), warnings };
}

export async function handleDeleteTemplate(env: ControlEnv, auth: AuthContext, templateId: string) {
  const result = await env.DB.prepare(
    "DELETE FROM label_templates WHERE template_id = ? AND org_id = ?",
  )
    .bind(templateId, auth.orgId)
    .run();
  if (result.meta.changes !== 1) throw notFound("Template", "template_not_found");
  return { deleted: true, template_id: templateId };
}
