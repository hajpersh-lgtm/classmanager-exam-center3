import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Exam, Game, Question, TeacherAvatar, TeacherProfile, User } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { ACTIVITY_LABELS } from '../auth/teacher-profile';

function teacherOnly(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش فقط برای حساب معلم در دسترس است.');
  return principal.userId;
}

/**
 * The public face of a teacher, shown to colleagues only.
 *
 * It exposes exactly what the colleague bank needs — name, last school, grades,
 * subjects and how much published material the designer has — and nothing
 * personal: no phone, no national code, no workspace settings.
 */
@Controller()
@UseGuards(SessionGuard)
export class ColleaguesController {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(TeacherProfile) private readonly profiles: Repository<TeacherProfile>,
    @InjectRepository(TeacherAvatar) private readonly avatars: Repository<TeacherAvatar>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(Game) private readonly games: Repository<Game>
  ) {}

  /** A designer profile plus the published counts a colleague can trust. */
  @Get('colleagues/:userId/profile')
  async profile(@CurrentPrincipal() principal: Principal, @Param('userId') userId: string) {
    // Only a signed-in teacher may look at another teacher's profile.
    teacherOnly(principal);
    if (!isUuid(userId)) throw errors.notFound('پروفایل پیدا نشد.');
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user || user.status !== 'active') throw errors.notFound('پروفایل پیدا نشد.');
    const profile = await this.profiles.findOne({ where: { userId } });
    const schools = profile && Array.isArray(profile.schools) ? profile.schools : [];
    const [publishedQuestions, publishedExams, publishedGames] = await Promise.all([
      this.questions
        .createQueryBuilder('q')
        .where('q.created_by = :userId', { userId })
        .andWhere("q.status = 'active'")
        .andWhere("q.publish_status = 'published'")
        .getCount(),
      this.exams.createQueryBuilder('e').where('e.created_by = :userId', { userId }).andWhere("e.status = 'published'").getCount(),
      this.games
        .createQueryBuilder('g')
        .where('g.owner_user_id = :userId', { userId })
        .andWhere("g.status = 'published'")
        .getCount()
    ]);
    const activityType = (profile && profile.activityType) || '';
    return {
      userId,
      fullName: (profile && [profile.firstName, profile.lastName].filter(Boolean).join(' ')) || user.name || '',
      // «نام آخرین مدرسه» — the most recently added school in the profile.
      lastSchool: schools.length ? schools[schools.length - 1] : '',
      schools,
      grades: profile && Array.isArray(profile.grades) ? profile.grades : [],
      subjects: profile && Array.isArray(profile.subjects) ? profile.subjects : [],
      activityType,
      activityLabel: ACTIVITY_LABELS[activityType] || '',
      // Reserved for the future badges/titles/accent system; empty for now.
      badges: profile && Array.isArray(profile.badges) ? profile.badges : [],
      title: (profile && profile.title) || '',
      accentColor: (profile && profile.accentColor) || '',
      avatarUrl: '/api/v1/colleagues/' + userId + '/avatar',
      stats: {
        questions: publishedQuestions,
        exams: publishedExams,
        games: publishedGames
      }
    };
  }

  /**
   * The profile picture of a teacher. Any signed-in teacher may see it (it is
   * shown on the designer card); the bytes still never sit at a public path.
   */
  @Get('colleagues/:userId/avatar')
  async avatar(@CurrentPrincipal() principal: Principal, @Param('userId') userId: string, @Res() res: Response) {
    teacherOnly(principal);
    if (!isUuid(userId)) throw errors.notFound('تصویری ثبت نشده است.');
    const row = await this.avatars.findOne({ where: { userId } });
    if (!row) throw errors.notFound('تصویری ثبت نشده است.');
    res.setHeader('Content-Type', row.contentType || 'image/jpeg');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.status(200).send(row.content);
  }

  /** The activity label table, so the UI never hard-codes Persian wording. */
  @Get('colleagues/activity-types')
  activityTypes() {
    return Object.keys(ACTIVITY_LABELS).map((value) => ({ value, label: ACTIVITY_LABELS[value] }));
  }
}
