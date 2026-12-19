import {
  COMPLIANCE_LABELS,
  CURRICULUM_LABELS,
  LICENSE_LABELS
} from './content-studio.constants';

export function questionView(row: any) {
  const issues = Array.isArray(row.validation_issues) ? row.validation_issues : [];
  const blocking = issues.some((issue: any) => issue && issue.severity === 'error');
  return {
    id: row.id,
    requestId: row.request_id,
    sourceId: row.source_id,
    sourcePage: row.source_page,
    status: row.status,
    questionType: row.question_type,
    difficulty: row.difficulty,
    complianceMode: row.compliance_mode,
    complianceLabel: COMPLIANCE_LABELS[row.compliance_mode] || row.compliance_mode,
    grade: row.grade,
    subject: row.subject,
    chapter: row.chapter,
    topic: row.topic,
    subtopic: row.subtopic,
    learningObjective: row.learning_objective,
    payload: row.payload || {},
    originalPayload: row.original_payload || {},
    validationIssues: issues,
    blocking,
    duplicateFlag: row.duplicate_flag === true,
    duplicateScore: Number(row.duplicate_score || 0),
    duplicateOfQuestionId: row.duplicate_of_question_id,
    sourceVerified: row.source_verified === true,
    sourceVerificationNote: row.source_verification_note || '',
    beyondTextbook: row.beyond_textbook === true,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    rejectionReason: row.rejection_reason || '',
    transferredQuestionId: row.transferred_question_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

export function requestView(
  row: any,
  sources?: Array<{
    sourceId: string;
    sourceTitle?: string;
    title?: string;
    position: number;
    pageFrom: number | null;
    pageTo: number | null;
  }>
) {
  return {
    id: row.id,
    requestedBy: row.requested_by,
    sourceId: row.source_id,
    sources: (sources || []).map((item) => ({
      sourceId: item.sourceId,
      title: item.sourceTitle || item.title || '',
      position: Number(item.position || 0),
      pageFrom: item.pageFrom == null ? null : Number(item.pageFrom),
      pageTo: item.pageTo == null ? null : Number(item.pageTo)
    })),
    status: row.status,
    requestedCount: Number(row.requested_count || 0),
    generatedCount: Number(row.generated_count || 0),
    remainingCount: Math.max(0, Number(row.requested_count || 0) - Number(row.generated_count || 0)),
    questionType: row.question_type,
    difficulty: row.difficulty,
    complianceMode: row.compliance_mode,
    complianceLabel: COMPLIANCE_LABELS[row.compliance_mode] || row.compliance_mode,
    grade: row.grade,
    subject: row.subject,
    chapter: row.chapter,
    topic: row.topic,
    subtopic: row.subtopic,
    learningObjective: row.learning_objective,
    pageFrom: row.page_from,
    pageTo: row.page_to,
    extraInstructions: row.extra_instructions || '',
    provider: row.provider,
    model: row.model,
    credentialId: row.credential_id || null,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    errorCode: row.error_code,
    errorMessage: row.error_message || '',
    createdAt: new Date(row.created_at).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null
  };
}

export function licenseLabel(status: string): string {
  return LICENSE_LABELS[status] || status || '';
}

export function nodeLabel(nodeType: string): string {
  return CURRICULUM_LABELS[nodeType] || nodeType || '';
}
