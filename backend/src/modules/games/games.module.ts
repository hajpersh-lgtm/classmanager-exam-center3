import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Game,
  GameAssignment,
  GameAttempt,
  GameContentToken,
  GamePackage,
  GamePackageFile,
  Student,
  WorkspaceGame
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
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
      WorkspaceGame
    ]),
    AuditModule,
    WorkspacesModule
  ],
  controllers: [GamesController, StudentGamesController, GamePackagesController, GameContentController],
  providers: [GamesService, GamePackagesService, GameContentTokenCleanup],
  exports: [GameContentTokenCleanup]
})
export class GamesModule {}
