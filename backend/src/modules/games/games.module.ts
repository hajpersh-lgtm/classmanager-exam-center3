import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClassRoom, Game, GameAssignment, GameAttempt, Student, WorkspaceGame } from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { GamesController } from './games.controller';
import { StudentGamesController } from './student-games.controller';
import { GamesService } from './games.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Game, GameAssignment, GameAttempt, ClassRoom, Student, WorkspaceGame]),
    AuditModule,
    WorkspacesModule
  ],
  controllers: [GamesController, StudentGamesController],
  providers: [GamesService]
})
export class GamesModule {}
