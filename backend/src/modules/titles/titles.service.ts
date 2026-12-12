import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Student } from '../../database/entities';
import { errors } from '../../common/errors';
import { participationTitleState } from './participation-titles';

/**
 * The student's participation counter and title.
 *
 * Only one source is read: the attempts the student actually delivered. The
 * count is global on purpose — the same account may belong to several teachers'
 * workspaces, and its delivered exams add up once across all of them, because
 * an attempt belongs to exactly one assignment and `(assignment_id,
 * student_id)` is unique. Opening an exam, a resumed attempt and a repeated
 * submit all leave that single row in place, so none of them raises the
 * counter. An assignment that never reached a final delivery has no row in the
 * counted statuses, and a deleted exam takes its attempts with it.
 */
@Injectable()
export class ParticipationTitlesService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Student) private readonly students: Repository<Student>
  ) {}

  async forStudent(studentId: string) {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student || student.status !== 'active') throw errors.unauthorized('حساب دانش‌آموز فعال نیست.');

    // A delivered sheet is `submitted` (the student's final submit, or a
    // server-side auto-delivery that records the same final status) and stays
    // counted once grading turns it into `graded`. `in_progress` (opened, not
    // finished) and `expired` (the deadline closed a sheet that was never
    // delivered) are not deliveries and are deliberately left out.
    const rows = await this.dataSource.query(
      `SELECT count(DISTINCT attempt.assignment_id)::int AS delivered
         FROM exam_attempts attempt
         JOIN exams exam ON exam.id = attempt.exam_id
        WHERE attempt.student_id = $1
          AND attempt.status IN ('submitted', 'graded')`,
      [student.id]
    );
    const delivered = Number(rows?.[0]?.delivered) || 0;
    const state = participationTitleState(delivered);
    return {
      studentId: student.id,
      fullName: student.fullName,
      deliveredExams: state.deliveredExams,
      title: state.title,
      next: state.next
    };
  }
}
