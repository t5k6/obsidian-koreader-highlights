import {
  DEFAULT_HIGHLIGHTS_FOLDER,
  DEFAULT_LOGS_FOLDER,
  DEFAULT_TEMPLATES_FOLDER,
} from "src/constants";
import { canonicalFieldKey } from "src/lib/metadata/fieldMapping";
import { Pathing } from "src/lib/pathing";
import type { KoreaderHighlightImporterSettings, PluginData } from "src/types";
import { CURRENT_SCHEMA_VERSION } from "src/types";
import { z } from "zod";
import { deepMerge } from "./deepMerge";

function coerceBoolLoose(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v === 1;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(s)) return true;
    if (["false", "0", "no", "n", "off", ""].includes(s)) return false;
    return false;
  }
  return false;
}

// --- Nested schemas (resilient) ---
export const TemplateSchema = z
  .object({
    useCustomTemplate: z.coerce.boolean().catch(false).default(false),
    source: z.enum(["vault", "external"]).catch("vault").default("vault"),
    selectedTemplate: z.string().min(1).catch("default").default("default"),
    templateDir: z
      .string()
      .min(1)
      .catch(DEFAULT_TEMPLATES_FOLDER)
      .default(DEFAULT_TEMPLATES_FOLDER),
    noteQuotingMode: z.enum(["auto", "manual", "never"]).catch("auto").default("auto"),
  })
  .passthrough();

export const FrontmatterSchema = z
  .object({
    disabledFields: z
      .array(z.string())
      .catch([] as string[])
      .default([] as string[]),
    customFields: z
      .array(z.string())
      .catch([] as string[])
      .default([] as string[]),
    useUnknownAuthor: z.coerce.boolean().catch(false).default(false),
    keywordsAsTags: z.enum(["none", "duplicate", "replace"]).catch("none").default("none"),
    durationFormat: z.enum(["formatted", "seconds"]).catch("formatted").default("formatted"),
  })
  .passthrough();

// --- Raw/partial schema for loading ---
export const RawSettingsSchema = z
  .object({
    koreaderScanPath: z.string().optional(),
    statsDbPathOverride: z.string().optional(),
    // Legacy key accepted to migrate to koreaderScanPath
    koreaderMountPoint: z.string().optional(),
    excludedFolders: z.array(z.string()).optional(),
    // Be resilient: accept bad arrays and default later
    allowedFileTypes: z
      .array(z.string())
      .catch(() => BASE_DEFAULTS.allowedFileTypes)
      .optional(),
    highlightsFolder: z.string().optional(),
    logToFile: z.coerce.boolean().optional(),
    logLevel: z
      .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
      .catch(() => BASE_DEFAULTS.logLevel)
      .optional(),
    logsFolder: z.string().optional(),
    enableFullDuplicateCheck: z.coerce.boolean().optional(),
    fileNameTemplate: z.string().optional(),
    useCustomFileNameTemplate: z.coerce.boolean().optional(),
    autoMergeOnAddition: z.coerce
      .boolean()
      .catch(() => BASE_DEFAULTS.autoMergeOnAddition)
      .optional(),
    silentImport: z.coerce
      .boolean()
      .catch(() => BASE_DEFAULTS.silentImport)
      .optional(),
    defaultMergeStrategy: z
      .enum(["merge", "replace", "skip"])
      .catch(() => BASE_DEFAULTS.defaultMergeStrategy)
      .optional(),
    maxHighlightGap: z.coerce
      .number()
      .int()
      .min(0)
      .catch(() => BASE_DEFAULTS.maxHighlightGap)
      .optional(),
    maxTimeGapMinutes: z.coerce
      .number()
      .int()
      .min(0)
      .catch(() => BASE_DEFAULTS.maxTimeGapMinutes)
      .optional(),
    mergeOverlappingHighlights: z.coerce
      .boolean()
      .catch(() => BASE_DEFAULTS.mergeOverlappingHighlights)
      .optional(),
    commentStyle: z
      .enum(["html", "md", "none"])
      .catch(() => BASE_DEFAULTS.commentStyle)
      .optional(),
    highlightSortOrder: z
      .enum(["page", "datetime"])
      .catch(() => BASE_DEFAULTS.highlightSortOrder)
      .optional(),
    backupRetentionDays: z.coerce
      .number()
      .int()
      .min(0)
      .catch(() => BASE_DEFAULTS.backupRetentionDays)
      .optional(),
    maxBackupsPerNote: z.coerce
      .number()
      .int()
      .min(0)
      .catch(() => BASE_DEFAULTS.maxBackupsPerNote)
      .optional(),
    scanTimeoutSeconds: z.coerce
      .number()
      .int()
      .min(1)
      .catch(() => BASE_DEFAULTS.scanTimeoutSeconds)
      .optional(),
    lastDeviceTimestamp: z.string().optional(),
    defaultsVersion: z.coerce.number().int().min(0).optional(),

    // Nested blocks (optional + partial + strip)
    template: TemplateSchema.partial().optional(),
    frontmatter: FrontmatterSchema.partial().optional(),
  })
  .strip();

// --- Base defaults (no circular refs) ---
export const BASE_DEFAULTS: KoreaderHighlightImporterSettings = {
  koreaderScanPath: "",
  statsDbPathOverride: "",
  excludedFolders: [
    "$RECYCLE.BIN",
    "System Volume Information",
    ".git",
    ".obsidian",
    ".stfolder",
    ".stversions",
  ],
  allowedFileTypes: [],
  highlightsFolder: DEFAULT_HIGHLIGHTS_FOLDER,
  logToFile: false,
  logLevel: 1 as 0 | 1 | 2 | 3,
  logsFolder: DEFAULT_LOGS_FOLDER,
  enableFullDuplicateCheck: false,
  fileNameTemplate: "{{title}} - {{authors}}",
  useCustomFileNameTemplate: false,
  autoMergeOnAddition: true,
  silentImport: false,
  defaultMergeStrategy: "merge" as const,
  maxHighlightGap: 5,
  maxTimeGapMinutes: 10,
  mergeOverlappingHighlights: true,
  commentStyle: "html" as const,
  highlightSortOrder: "page" as const,
  backupRetentionDays: 30,
  maxBackupsPerNote: 5,
  scanTimeoutSeconds: 8,
  defaultsVersion: 1,
  template: {
    useCustomTemplate: false,
    source: "vault",
    selectedTemplate: "default",
    templateDir: DEFAULT_TEMPLATES_FOLDER,
    noteQuotingMode: "auto",
  },
  frontmatter: {
    disabledFields: [],
    customFields: [],
    useUnknownAuthor: false,
    keywordsAsTags: "none",
    durationFormat: "formatted",
  },
};

export function normalizeSettings(raw: unknown): KoreaderHighlightImporterSettings {
  // Parse raw data using Zod schema. Fallback to an empty object on failure.
  const parsedRes = RawSettingsSchema.safeParse(raw ?? {});
  const parsedData = parsedRes.success ? parsedRes.data : {};

  // We use a type assertion here because Zod's inferred type from a partial & optional schema
  // is more complex than our target Partial type.
  const migratedData = {
    ...parsedData,
  } as Partial<KoreaderHighlightImporterSettings> & {
    koreaderMountPoint?: string;
  };

  if (
    migratedData.koreaderScanPath == null &&
    typeof migratedData.koreaderMountPoint === "string"
  ) {
    migratedData.koreaderScanPath = migratedData.koreaderMountPoint;
  }
  // Always remove the legacy key to prevent it from being saved.
  delete migratedData.koreaderMountPoint;

  const merged = deepMerge(BASE_DEFAULTS, migratedData);
  merged.koreaderScanPath = Pathing.normalizeSystemPath(merged.koreaderScanPath);
  merged.statsDbPathOverride = merged.statsDbPathOverride
    ? Pathing.normalizeSystemPath(merged.statsDbPathOverride)
    : "";
  merged.highlightsFolder = Pathing.toVaultPath(merged.highlightsFolder);
  merged.logsFolder = Pathing.toVaultPath(merged.logsFolder);
  merged.template.templateDir = Pathing.toVaultPath(merged.template.templateDir);

  const rawObj = (raw ?? {}) as Record<string, unknown>;
  if ("logToFile" in rawObj) {
    merged.logToFile = coerceBoolLoose(rawObj.logToFile);
  }
  if (
    rawObj.frontmatter &&
    typeof rawObj.frontmatter === "object" &&
    rawObj.frontmatter !== null &&
    "useUnknownAuthor" in rawObj.frontmatter
  ) {
    merged.frontmatter.useUnknownAuthor = coerceBoolLoose(
      (rawObj.frontmatter as any).useUnknownAuthor,
    );
  }

  merged.excludedFolders = merged.excludedFolders.map((f) => String(f).trim()).filter(Boolean);
  merged.frontmatter.disabledFields = [
    ...new Set(
      merged.frontmatter.disabledFields.map((f) => canonicalFieldKey(String(f))).filter(Boolean),
    ),
  ];

  merged.allowedFileTypes = Array.isArray(merged.allowedFileTypes)
    ? merged.allowedFileTypes.map((s) => String(s).toLowerCase())
    : [...BASE_DEFAULTS.allowedFileTypes];

  // --- Defaults migration: v1 → v2 ---
  // v1 excludedFolders included ".adds" and ".kobo" which prevented scanning KOReader's
  // own home directory (e.g. .adds/koreader/ on Kobo). Remove them unconditionally
  // because there is no valid use case for excluding the KOReader root.
  // v1 allowedFileTypes default was ["epub", "pdf", "mobi", "cbz"] which silently dropped
  // other formats (html, djvu, fb2, txt, azw3, cbr). Only migrate if the array exactly
  // matches the old default (user-customized lists are preserved).
  if ((merged.defaultsVersion ?? 0) < 2) {
    // Remove .adds and .kobo from excludedFolders
    merged.excludedFolders = merged.excludedFolders.filter(
      (f) => f.toLowerCase() !== ".adds" && f.toLowerCase() !== ".kobo",
    );

    // If allowedFileTypes matches the old default, upgrade to allow-all
    const OLD_ALLOWED_TYPES = ["epub", "pdf", "mobi", "cbz"];
    if (
      merged.allowedFileTypes.length === OLD_ALLOWED_TYPES.length &&
      OLD_ALLOWED_TYPES.every((t, i) => merged.allowedFileTypes[i] === t)
    ) {
      merged.allowedFileTypes = [];
    }

    merged.defaultsVersion = 2;
  }

  return merged;
}

// Canonical default settings value used by tests and callers that need a baseline
export const DEFAULT_SETTINGS: KoreaderHighlightImporterSettings = normalizeSettings({});

// Type-safe data normalization function
export function normalizePluginData(raw: unknown): PluginData {
  // Type-safe property access
  const rawObj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  return {
    schemaVersion:
      typeof rawObj.schemaVersion === "number" && Number.isInteger(rawObj.schemaVersion)
        ? rawObj.schemaVersion
        : CURRENT_SCHEMA_VERSION,
    settings: normalizeSettings(rawObj.settings),
    appliedMigrations: Array.isArray(rawObj.appliedMigrations)
      ? rawObj.appliedMigrations.filter((x): x is string => typeof x === "string")
      : [],
    lastPluginMigratedTo:
      typeof rawObj.lastPluginMigratedTo === "string" ? rawObj.lastPluginMigratedTo : undefined,
  };
}
