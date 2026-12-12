import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Student } from '../../database/entities';
import { ParticipationTitlesController } from './titles.controller';
import { ParticipationTitlesService } from './titles.service';

/** The student's participation counter and title (read-only). */
@Module({
  imports: [TypeOrmModule.forFeature([Student])],
  controllers: [ParticipationTitlesController],
  providers: [ParticipationTitlesService]
})
export class ParticipationTitlesModule {}
