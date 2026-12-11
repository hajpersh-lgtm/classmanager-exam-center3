import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Game,
  GameAssignment,
  GameAttempt,
  GameContentToken,
  GameImport,
  GamePackage,
  GamePackageFile,
  GameUpdate,
  GameVersion,
  Student,
  TeacherProfile,
  User,
  WorkspaceGame
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { FeaturesModule } from '../features/features.module';
import { SettingsModule } from '../settings/settings.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { DedupModule } from '../dedup/dedup.module';
import { GamesController } from './games.controller';
import { GameContentController, GamePackagesController } from './game-packages.controller';
import { GamePackagesService } from './game-packages.service';
import { GameContentTokenCleanup } from './game-content-token-cleanup.service';
import { StudentGamesController } from './student-games.controller';
import { GamesService } from './games.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Game,
      GameAssignment,
      GameAttempt,
      GamePackage,
      GamePackageFile,
      GameContentToken,
      ClassRoom,
      Student,
      WorkspaceGame,
      GameVersion,
      GameImport,
      GameUpdate,
      TeacherProfile,
      User
    ]),
    AuditModule,
    FeaturesModule,
    SettingsModule,
    WorkspacesModule,
    DedupModule
  ],
  controllers: [GamesController, StudentGamesController, GamePackagesController, GameContentController],
  providers: [GamesService, GamePackagesService, GameContentTokenCleanup],
  exports: [GameContentTokenCleanup, GamePackagesService]
})
export class GamesModule {}
