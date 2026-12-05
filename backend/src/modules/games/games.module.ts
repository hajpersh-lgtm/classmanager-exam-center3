import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WorkspaceGame } from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { GamesController } from './games.controller';

@Module({
  imports: [TypeOrmModule.forFeature([WorkspaceGame]), AuditModule, WorkspacesModule],
  controllers: [GamesController]
})
export class GamesModule {}
