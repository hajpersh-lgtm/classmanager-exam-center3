import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import {
  cleanText,
  CURRICULUM_LABELS,
  CURRICULUM_NODE_TYPES,
  CURRICULUM_PARENT_TYPE,
  isOneOf
} from './content-studio.constants';

function nodeView(row: any) {
  return {
    id: row.id,
    parentId: row.parent_id,
    nodeType: row.node_type,
    nodeTypeLabel: CURRICULUM_LABELS[row.node_type] || row.node_type,
    title: row.title,
    grade: row.grade || '',
    subject: row.subject || '',
    sourceId: row.source_id,
    position: Number(row.position || 0),
    active: row.active === true,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

/**
 * Extensible curriculum hierarchy: grade → subject → book → chapter → lesson →
 * section → topic → subtopic → learning objective. Nodes are independent of any
 * one book or subject; entries are deactivated rather than hard-deleted so old
 * questions keep resolving their classification.
 */
@Injectable()
export class ContentStudioCurriculumService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {}

  async list(query: Record<string, string> = {}) {
    const where: string[] = [];
    const args: any[] = [];
    const add = (clause: string, value: any) => {
      args.push(value);
      where.push(clause.replace('?', `$${args.length}`));
    };
    if (query?.grade) add('grade = ?', cleanText(query.grade, 60));
    if (query?.subject) add('subject = ?', cleanText(query.subject, 120));
    if (query?.nodeType && isOneOf(CURRICULUM_NODE_TYPES, query.nodeType)) add('node_type = ?', query.nodeType);
    if (query?.sourceId && isUuid(query.sourceId)) add('source_id = ?', query.sourceId);
    if (query?.active === 'true') where.push('active = true');
    const rows: any[] = await this.dataSource.query(
      `SELECT id, parent_id, node_type, title, grade, subject, source_id, position, active, created_at, updated_at
         FROM curriculum_nodes ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY grade, subject, position, created_at`,
      args
    );
    return { items: rows.map(nodeView), options: { nodeTypes: CURRICULUM_NODE_TYPES, labels: CURRICULUM_LABELS } };
  }

  async create(actor: string, body: any, ip = '') {
    const nodeType = cleanText(body?.nodeType, 30);
    if (!isOneOf(CURRICULUM_NODE_TYPES, nodeType)) throw errors.validation('نوع سطح برنامهٔ درسی معتبر نیست.');
    const title = cleanText(body?.title, 200);
    if (title.length < 2) throw errors.validation('عنوان این سطح را وارد کنید.');
    let parent: any = null;
    const parentId = body?.parentId ? String(body.parentId) : null;
    if (parentId) {
      if (!isUuid(parentId)) throw errors.validation('شناسهٔ سطح والد معتبر نیست.');
      const rows: any[] = await this.dataSource.query(`SELECT * FROM curriculum_nodes WHERE id = $1`, [parentId]);
      if (!rows.length) throw errors.validation('سطح والد انتخاب‌شده پیدا نشد.');
      parent = rows[0];
      const expected = CURRICULUM_PARENT_TYPE[nodeType];
      if (expected && !expected.split('|').includes(parent.node_type)) {
        const first = expected.split('|')[0];
        throw errors.validation(`سطح «${CURRICULUM_LABELS[nodeType]}» باید زیر «${CURRICULUM_LABELS[first]}» قرار گیرد.`);
      }
    } else if (CURRICULUM_PARENT_TYPE[nodeType]) {
      throw errors.validation(`برای سطح «${CURRICULUM_LABELS[nodeType]}» انتخاب سطح والد الزامی است.`);
    }
    const grade = cleanText(body?.grade !== undefined ? body.grade : parent?.grade, 60);
    const subject = cleanText(body?.subject !== undefined ? body.subject : parent?.subject, 120);
    const sourceId = body?.sourceId && isUuid(body.sourceId) ? body.sourceId : parent?.source_id || null;
    const position = Number.isFinite(Number(body?.position)) ? Math.trunc(Number(body.position)) : 0;
    const rows: any[] = await this.dataSource.query(
      `INSERT INTO curriculum_nodes (parent_id, node_type, title, grade, subject, source_id, position, active, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8)
       RETURNING *`,
      [parentId, nodeType, title, grade, subject, sourceId, position, actor]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.curriculum.created',
      entity: 'curriculum_node',
      entityId: rows[0].id,
      metadata: { nodeType, title, parentId },
      ip
    });
    return nodeView(rows[0]);
  }

  async update(actor: string, id: string, body: any, ip = '') {
    if (!isUuid(id)) throw errors.notFound('سطح برنامهٔ درسی پیدا نشد.');
    const existingRows: any[] = await this.dataSource.query(`SELECT * FROM curriculum_nodes WHERE id = $1`, [id]);
    if (!existingRows.length) throw errors.notFound('سطح برنامهٔ درسی پیدا نشد.');
    const existing = existingRows[0];
    const title = body?.title !== undefined ? cleanText(body.title, 200) : existing.title;
    if (title.length < 2) throw errors.validation('عنوان این سطح را وارد کنید.');
    const grade = body?.grade !== undefined ? cleanText(body.grade, 60) : existing.grade;
    const subject = body?.subject !== undefined ? cleanText(body.subject, 120) : existing.subject;
    const position = body?.position !== undefined && Number.isFinite(Number(body.position))
      ? Math.trunc(Number(body.position))
      : existing.position;
    const active = body?.active === undefined ? existing.active === true : body.active === true;
    await this.dataSource.query(
      `UPDATE curriculum_nodes
          SET title = $2, grade = $3, subject = $4, position = $5, active = $6, updated_at = now()
        WHERE id = $1`,
      [id, title, grade, subject, position, active]
    );
    await this.audit.record({
      actorUserId: actor,
      action: active ? 'content_studio.curriculum.updated' : 'content_studio.curriculum.deactivated',
      entity: 'curriculum_node',
      entityId: id,
      metadata: { title, active },
      ip
    });
    const rows: any[] = await this.dataSource.query(`SELECT * FROM curriculum_nodes WHERE id = $1`, [id]);
    return nodeView(rows[0]);
  }
}
