import { indexVerbs } from "./indexVerbs.js";
import type {
  CoreCandidateRecord,
  ExtractManifest,
  ExtractedObjectRecord,
  ExtractedPropertyDefinitionRecord,
  ExtractedPropertyValueRecord,
  ExtractedVerbRecord,
  ObjectRef
} from "@sindomecorp/toaststunt-db-extractor";
import { inspectExtractDir, type InspectResult } from "./inspect/inspectExtractDir.js";
import { validateExtractDir, type ValidationResult } from "./validate/validateExtractDir.js";
import { resolveMooCodeGraph } from "./resolve/resolveMooCodeGraph.js";
import type { ResolveMooCodeGraphOptions, ResolveProgressEvent, ResolveResult, ResolveStats } from "./resolve/types.js";
import { formatUnresolvedReport, reportUnresolved } from "./report/reportUnresolved.js";
import { formatCoverageReport, reportCoverage } from "./report/reportCoverage.js";
import { formatIssuesReport, reportIssues } from "./report/reportIssues.js";
import { formatUnusedVerbsReport, reportUnusedVerbs } from "./report/reportUnusedVerbs.js";
import { formatUnprogrammedVerbsReport, reportUnprogrammedVerbs } from "./report/reportUnprogrammedVerbs.js";
import { formatCodeInsightsReport, reportCodeInsights } from "./report/reportCodeInsights.js";
import { formatMutationInvariantsReport, reportMutationInvariants } from "./report/reportMutationInvariants.js";
import {
  DEFAULT_REPORT_CONFIG_PATH,
  cloneDefaultReportConfig,
  defaultReportConfig,
  loadReportConfig,
  mergeCodeInsightConfig
} from "./report/reportConfig.js";
import { contextForIssue, contextForVerb, formatIssueContext, formatVerbContext } from "./context/contextBundles.js";
import { buildIssueWebReport, formatIssueWebReportHtml, serveIssueWebReport } from "./web/issueReportServer.js";
import {
  explainReceiver,
  formatCallerQuery,
  formatReceiverExplanation,
  formatRefQuery,
  formatSourceVerbQuery,
  queryCallers,
  queryRefs,
  querySourceVerb
} from "./query/queryResolvedGraph.js";
import type {
  ReportUnresolvedOptions,
  UnresolvedPropertyAccessGroup,
  UnresolvedReport,
  UnresolvedVerbCallGroup,
  UnresolvedReasonGroup
} from "./report/reportUnresolved.js";
import type { CoverageReasonGroup, CoverageReport, ReportCoverageOptions } from "./report/reportCoverage.js";
import type { IssueBucket, IssueBucketSummary, IssueDomain, IssueFinding, IssuesReport, ReportIssuesOptions } from "./report/reportIssues.js";
import type {
  ExternalEntrypointBucket,
  ExternalEntrypointFinding,
  ExternalEntrypointSummary,
  ReportUnusedVerbsOptions,
  UnusedVerbBucket,
  UnusedVerbBucketSummary,
  UnusedVerbEntrypointKind,
  UnusedVerbFinding,
  UnusedVerbsReport
} from "./report/reportUnusedVerbs.js";
import type {
  ReportUnprogrammedVerbsOptions,
  UnprogrammedVerbBucket,
  UnprogrammedVerbBucketSummary,
  UnprogrammedVerbFinding,
  UnprogrammedVerbsReport
} from "./report/reportUnprogrammedVerbs.js";
import type {
  CodeInsightBucket,
  CodeInsightBucketSummary,
  CodeInsightFinding,
  CodeInsightsReport,
  ReportCodeInsightsOptions
} from "./report/reportCodeInsights.js";
import type {
  MutationInvariantBucket,
  MutationInvariantBucketSummary,
  MutationInvariantFinding,
  MutationInvariantsReport,
  ReportMutationInvariantsOptions,
  ValueShape
} from "./report/reportMutationInvariants.js";
import type { CodeInsightReportConfig, DeadCodeReportConfig, LoadedReportConfig, MutationInvariantReportConfig, ReportConfig } from "./report/reportConfig.js";
import type {
  ContextIssueOptions,
  ContextVerbOptions,
  IssueContextBundle,
  SourceSnippet,
  VerbContextBundle
} from "./context/contextBundles.js";
import type {
  BuildIssueWebReportOptions,
  IssueWebReport,
  IssueWebReportBucket,
  IssueWebReportIssue,
  IssueWebReportReasonGroup,
  IssueWebReportSnippet,
  ServedIssueWebReport,
  ServeIssueWebReportOptions
} from "./web/issueReportServer.js";
import type {
  CallerQueryResult,
  ExplainReceiverOptions,
  QueryCallersOptions,
  QueryRefsOptions,
  QuerySourceVerbOptions,
  ReceiverExplanation,
  RefQueryResult,
  SourceVerbQueryResult
} from "./query/queryResolvedGraph.js";
import type {
  FlowConfidence,
  FlowProvenance,
  FlowUnresolvedReason,
  FlowValueKind,
  InferredReceiverCandidateFact,
  LocalVariableStateFact
} from "./flow/types.js";

export type {
  CoreCandidateRecord,
  ExtractManifest,
  ExtractedObjectRecord,
  ExtractedPropertyDefinitionRecord,
  ExtractedPropertyValueRecord,
  ExtractedVerbRecord,
  ObjectRef
};
export { inspectExtractDir, validateExtractDir };
export { resolveMooCodeGraph };
export { exportSqlite, type ExportSqliteOptions, type ExportSqliteResult } from "./sqlite/exportSqlite.js";
export { SQLITE_SCHEMA_VERSION } from "./sqlite/schema.js";
export { formatUnresolvedReport, reportUnresolved };
export { formatCoverageReport, reportCoverage };
export { formatIssuesReport, reportIssues };
export { formatUnprogrammedVerbsReport, reportUnprogrammedVerbs };
export { formatUnusedVerbsReport, reportUnusedVerbs };
export { formatCodeInsightsReport, reportCodeInsights };
export { formatMutationInvariantsReport, reportMutationInvariants };
export { DEFAULT_REPORT_CONFIG_PATH, cloneDefaultReportConfig, defaultReportConfig, loadReportConfig, mergeCodeInsightConfig };
export { contextForIssue, contextForVerb, formatIssueContext, formatVerbContext };
export { buildIssueWebReport, formatIssueWebReportHtml, serveIssueWebReport };
export {
  explainReceiver,
  formatCallerQuery,
  formatReceiverExplanation,
  formatRefQuery,
  formatSourceVerbQuery,
  queryCallers,
  queryRefs,
  querySourceVerb
};
export type {
  InspectResult,
  ValidationResult,
  ResolveMooCodeGraphOptions,
  ResolveProgressEvent,
  ResolveResult,
  ResolveStats,
  ReportUnresolvedOptions,
  UnresolvedPropertyAccessGroup,
  UnresolvedReport,
  UnresolvedVerbCallGroup,
  UnresolvedReasonGroup,
  CoverageReasonGroup,
  CoverageReport,
  ReportCoverageOptions,
  IssueBucket,
  IssueBucketSummary,
  IssueDomain,
  IssueFinding,
  IssuesReport,
  ReportIssuesOptions,
  ExternalEntrypointBucket,
  ExternalEntrypointFinding,
  ExternalEntrypointSummary,
  ReportUnusedVerbsOptions,
  UnusedVerbBucket,
  UnusedVerbBucketSummary,
  UnusedVerbEntrypointKind,
  UnusedVerbFinding,
  UnusedVerbsReport,
  ReportUnprogrammedVerbsOptions,
  UnprogrammedVerbBucket,
  UnprogrammedVerbBucketSummary,
  UnprogrammedVerbFinding,
  UnprogrammedVerbsReport,
  CodeInsightBucket,
  CodeInsightBucketSummary,
  CodeInsightFinding,
  CodeInsightsReport,
  ReportCodeInsightsOptions,
  MutationInvariantBucket,
  MutationInvariantBucketSummary,
  MutationInvariantFinding,
  MutationInvariantsReport,
  ReportMutationInvariantsOptions,
  ValueShape,
  CodeInsightReportConfig,
  DeadCodeReportConfig,
  MutationInvariantReportConfig,
  LoadedReportConfig,
  ReportConfig,
  ContextIssueOptions,
  ContextVerbOptions,
  IssueContextBundle,
  SourceSnippet,
  VerbContextBundle,
  BuildIssueWebReportOptions,
  IssueWebReport,
  IssueWebReportBucket,
  IssueWebReportIssue,
  IssueWebReportReasonGroup,
  IssueWebReportSnippet,
  ServedIssueWebReport,
  ServeIssueWebReportOptions,
  CallerQueryResult,
  ExplainReceiverOptions,
  QueryCallersOptions,
  QueryRefsOptions,
  QuerySourceVerbOptions,
  ReceiverExplanation,
  RefQueryResult,
  SourceVerbQueryResult,
  FlowConfidence,
  FlowProvenance,
  FlowUnresolvedReason,
  FlowValueKind,
  InferredReceiverCandidateFact,
  LocalVariableStateFact
};

export interface IndexMooCodeGraphOptions {
  extractDir: string;
  outputDir: string;
  overwrite?: boolean;
  pretty?: boolean;
  quiet?: boolean;
  onProgress?: (event: IndexProgressEvent) => void;
}

export interface IndexProgressEvent {
  phase: "load_manifest" | "load_verbs" | "parse_code" | "emit_facts" | "write_manifest" | "done";
  message?: string;
  current?: number;
  total?: number;
}

export interface IndexStats {
  verbCount: number;
  verbCodeFileCount: number;
  parsedFileCount: number;
  parseErrorCount: number;
  callsiteCount: number;
  functionCallCount: number;
  objectRefCount: number;
  systemObjectRefCount: number;
  propertyAccessCount: number;
  assignmentCount: number;
  localBindingCount: number;
  destructuringBindingCount: number;
  loopBindingCount: number;
  branchGuardCount: number;
  verbMetricCount: number;
  identifierRefCount: number;
  stringLiteralCount: number;
  commentCount: number;
}

export interface IndexResult {
  extractDir: string;
  outputDir: string;
  stats: IndexStats;
}

export async function indexMooCodeGraph(options: IndexMooCodeGraphOptions): Promise<IndexResult> {
  return indexVerbs(options);
}

export { querySqlite, GraphQueryError, type GraphQuery, type GraphOperation } from "./sqlite/query.js";
export { generateApiKey, serveGraphApi } from "./sqlite/api.js";
export { refreshSqlite } from "./sqlite/refresh.js";
