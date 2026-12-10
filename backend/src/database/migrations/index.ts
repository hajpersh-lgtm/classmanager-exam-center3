import { InitialSchema1700000000000 } from './1700000000000-InitialSchema';
import { WorkspaceSettingsAndGames1700000000100 } from './1700000000100-WorkspaceSettingsAndGames';
import { QuestionBank1700000000200 } from './1700000000200-QuestionBank';
import { StudentAccounts1700000000300 } from './1700000000300-StudentAccounts';
import { QuestionTaxonomy1700000000400 } from './1700000000400-QuestionTaxonomy';
import { SuperAdmin1700000000500 } from './1700000000500-SuperAdmin';
import { EducationalGames1700000000600 } from './1700000000600-EducationalGames';
import { Html5GamePackages1700000000700 } from './1700000000700-Html5GamePackages';
import { AiInfrastructure1700000000800 } from './1700000000800-AiInfrastructure';
import { AiQuotaRefunds1700000000900 } from './1700000000900-AiQuotaRefunds';
import { ExactExamPoints1700000001000 } from './1700000001000-ExactExamPoints';
import { ResultWithdrawal1700000001100 } from './1700000001100-ResultWithdrawal';
import { AccountsAndIdentity1700000001200 } from './1700000001200-AccountsAndIdentity';
import { EnrollmentDecision1700000001300 } from './1700000001300-EnrollmentDecision';
import { TeacherProfiles1700000001400 } from './1700000001400-TeacherProfiles';
import { TeacherProfileDetails1700000001500 } from './1700000001500-TeacherProfileDetails';
import { StudentPhotos1700000001600 } from './1700000001600-StudentPhotos';
import { ColleagueExamBank1700000001700 } from './1700000001700-ColleagueExamBank';
import { ContentDuplicates1700000001800 } from './1700000001800-ContentDuplicates';
import { TaxonomyFields1700000001900 } from './1700000001900-TaxonomyFields';
import { SharedExamHashes1700000002000 } from './1700000002000-SharedExamHashes';

/**
 * The one migration registry.
 *
 * The application (TypeOrmModule) and the `npm run migrate` runner
 * (`data-source.ts`) both read this list, so a new migration can never be
 * applied by one path and silently skipped by the other. Order is the order
 * TypeORM records and applies; never edit an applied migration, add a new one.
 */
export const MIGRATIONS = [
  InitialSchema1700000000000,
  WorkspaceSettingsAndGames1700000000100,
  QuestionBank1700000000200,
  StudentAccounts1700000000300,
  QuestionTaxonomy1700000000400,
  SuperAdmin1700000000500,
  EducationalGames1700000000600,
  Html5GamePackages1700000000700,
  AiInfrastructure1700000000800,
  AiQuotaRefunds1700000000900,
  ExactExamPoints1700000001000,
  ResultWithdrawal1700000001100,
  AccountsAndIdentity1700000001200,
  EnrollmentDecision1700000001300,
  TeacherProfiles1700000001400,
  TeacherProfileDetails1700000001500,
  StudentPhotos1700000001600,
  ColleagueExamBank1700000001700,
  ContentDuplicates1700000001800,
  TaxonomyFields1700000001900,
  SharedExamHashes1700000002000
];
