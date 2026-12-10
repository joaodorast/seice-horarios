import { academicClassSegment } from '../shared/academicRules.js';
import { reviewAssignments } from '../shared/assignmentReview.js';
import {matchesClassScope,type ClassScopeRule} from './coordination.js';
import { installAcademicRules } from './academicRules.js';
import { WEEKDAY_LABEL } from '../shared/labels.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z, type ZodType } from 'zod';
import { LESSON_LOCK_KEY, type Database } from './db.js';
import { createRepository, type Repository } from './repository.js';
import { ImportFailure, runImport } from './import.js';
import { AuthError, createAuth, sameOriginGuard } from './auth.js';
import {
  classSchema,
  importRequestSchema,
  assignmentBatchSchema,
  assignmentReviewSchema,
  availabilitySchema,
  lessonBatchSchema,
  loginSchema,
  lessonSchema,
  periodsReplaceSchema,
  settingsSchema,
  shiftParamSchema,
  statusSchema,
  subjectSchema,
  teacherSchema,
  teacherPayrollSchema,
  payrollHoursBatchSchema,
  resolvePayrollReferenceSchema,
  unitSchema,
  type LessonInput,
} from '../shared/schemas.js';
import { hasBlockingIssues, validateLesson } from '../shared/conflicts.js';
import { IMPORT_KINDS, type ImportKind } from '../shared/import.js';
import type { SchoolClass,LessonIssue } from '../shared/types.js';

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: { fields?: Record<string, string>; issues?: LessonIssue[]; details?: Record<string, unknown> } = {},
  ) {
    super(message);
  }
}

function parse<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.join('.') || '_';
      if (!fields[key]) fields[key] = issue.message;
    }
    throw new HttpError(422, 'validation_error', 'Alguns campos precisam ser corrigidos.', { fields });
  }
  return result.data;
}

function idParam(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'invalid_id', 'Identificador inválido.');
  return id;
}

function isOverlapError(error: unknown) {
  return error instanceof Error && error.message.includes('LESSON_OVERLAP');
}

/** O professor não atua na unidade da turma (gatilho lessons_unit_guard). */
function isUnitError(error: unknown) {
  return error instanceof Error && error.message.includes('TEACHER_NOT_IN_UNIT');
}

/** Violação de índice único no PostgreSQL (código 23505). */
function isUniqueError(error: unknown) {
  return (error as { code?: string } | null)?.code === '23505';
}

/** Falha de conexão com o banco na nuvem (rede, credenciais ou banco indisponível). */
function isConnectionError(error: unknown) {
  const code = (error as { code?: string } | null)?.code ?? '';
  return (
    ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', '28P01', '57P01', '53300'].includes(code) ||
    (error instanceof Error && /timeout exceeded when trying to connect|Connection terminated/i.test(error.message))
  );
}

const PHOTO_MAX_BYTES = 300_000;
/** Assinaturas dos formatos aceitos: confere o conteúdo, não só o tipo declarado. */
const PHOTO_SIGNATURES: Record<string, (b: Buffer) => boolean> = {
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
};

function decodePhoto(dataUrl: unknown): { mime: string; data: Buffer } {
  const match = typeof dataUrl === 'string' ? /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl) : null;
  if (!match) throw new HttpError(422, 'invalid_photo', 'Envie uma imagem nos formatos WEBP, JPEG ou PNG.');
  const data = Buffer.from(match[2], 'base64');
  if (data.length > PHOTO_MAX_BYTES) throw new HttpError(413, 'photo_too_large', 'A foto ficou grande demais. Escolha outra imagem.');
  if (!PHOTO_SIGNATURES[match[1]](data)) throw new HttpError(422, 'invalid_photo', 'O arquivo enviado não é uma imagem válida.');
  return { mime: match[1], data };
}

export function createApp(db: Database, options: { staticDir?: string } = {}) {
  const repo = createRepository(db);
  const auth = createAuth(db);
  const app = express();
  app.disable('x-powered-by');
  // Atrás de proxy (Vercel), para reconhecer HTTPS e marcar o cookie de sessão como seguro.
  app.set('trust proxy', true);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  // Importações de planilhas trazem milhares de linhas (a Vercel aceita corpos de até 4,5 MB).
  app.use('/api/import', express.json({ limit: '4mb' }));
  // Fotos chegam já reduzidas pelo navegador; o limite folgado cobre a codificação base64.
  app.use(/^\/api\/teachers\/\d+\/photo$/, express.json({ limit: '1mb' }));
  app.use(express.json({ limit: '200kb' }));

  const api = express.Router();
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.use(sameOriginGuard);

  api.get('/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true, database: db.kind });
  });

  // ---------------- Acesso ----------------
  api.post('/auth/login', async (req, res) => {
    const { email, password, remember } = parse(loginSchema, req.body);
    res.json({ user: await auth.login(req, res, email, password, remember) });
  });

  api.post('/auth/logout', (req, res) => {
    auth.logout(req, res);
    res.status(204).end();
  });

  // ---------------- Unidades ----------------
  /** Unidades que o usuário da sessão pode enxergar: todas para admin, apenas a dele para coordenador. */
  const visibleUnitIds = (res: Response): number[] | null => {
    const user = res.locals.user as { role?: string; unitId?: number | null } | undefined;
    if (!user) return null;
    // Demonstração e coordenação enxergam apenas a própria unidade.
    if (user.role === 'coordenador' || user.role === 'demo') {
      return user.unitId === null || user.unitId === undefined ? [] : [user.unitId];
    }
    // Admin enxerga as unidades reais; a unidade de demonstração fica só para a conta teste@seice.com.
    return (res.locals.adminUnitIds as number[] | undefined) ?? null;
  };

  /** Unidades reais (tudo que não é a unidade de demonstração). */
  let realUnitIds: number[] | undefined;
  async function adminUnits(): Promise<number[]> {
    if (!realUnitIds) {
      const units = await repo.listUnits();
      const demo = units.filter((u) => u.code === 'DEMO').map((u) => u.id);
      realUnitIds = units.filter((u) => !demo.includes(u.id)).map((u) => u.id);
    }
    return realUnitIds;
  }

  /** A unidade só pode ser tocada por admin ou pelo coordenador da própria unidade. */
  function assertUnitWrite(res: Response, unitId: number) {
    const user = res.locals.user as { role?: string; unitId?: number | null } | undefined;
    if (!user) throw new HttpError(401, 'unauthorized', 'Sua sessão expirou. Entre novamente.');
    if (user.role === 'admin') return;
    if (user.unitId !== unitId) {
      throw new HttpError(403, 'wrong_unit', 'Esta unidade pertence a outra coordenação. Só a administração pode alterá-la.');
    }
  }

  api.get('/auth/me', async (req, res) => {
    const user = await auth.sessionUser(req, res);
    if (!user) throw new HttpError(401, 'unauthorized', 'Entre com seu e-mail e senha.');
    const unit = user.unitId ? await repo.getUnit(user.unitId) : undefined;
    res.json({ user: { ...user, unit } });
  });

  api.use(auth.middleware);

  /**
   * Conta de demonstração: enxerga o sistema com dados fictícios, mas não altera nada.
   * Vale para toda a API depois do login; entrar e sair continuam funcionando normalmente.
   */
  api.use(async (_req, res, next) => {
    const user = res.locals.user as { role?: string } | undefined;
    if (user?.role !== 'coordenador' && user?.role !== 'demo') {
      res.locals.adminUnitIds = await adminUnits();
    }
    next();
  });

  api.use((req, res, next) => {
    const user = res.locals.user as { role?: string } | undefined;
    if (user?.role === 'demo' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      res.status(403).json({
        error: {
          code: 'demo_read_only',
          message: 'Esta é uma conta de demonstração: os dados são fictícios e não podem ser alterados. Entre com o seu acesso para cadastrar.',
        },
      });
      return;
    }
    next();
  });

  /**
   * Coordenadores consultam todos os professores reais; turmas e aulas seguem unidade e coordenação.
   * Os conflitos continuam considerando as duas unidades — por exemplo, que a Naissa já
   * tem aula em Campos Elíseos no horário que se pretende usar em Jardim Primavera.
   */
  function canReadClass(res:Response,c:Pick<SchoolClass,'name'|'grade'|'unitId'>):boolean {
    const allowed=visibleUnitIds(res),user=res.locals.user;
    return (!allowed||c.unitId!==undefined&&allowed.includes(c.unitId))&&(user?.role!=='coordenador'||matchesClassScope(user.classScope as ClassScopeRule[]|null,c));
  }
  function assertClassAccess(res:Response,c:Pick<SchoolClass,'name'|'grade'|'unitId'>|undefined){
    if(!c)return;assertUnitAccess(res,c.unitId);
    if(!canReadClass(res,c))throw new HttpError(403,'wrong_coordination','Esta turma pertence a outra coordenação.');
  }
  async function scopedData(res:Response){
    const allowed=visibleUnitIds(res),user=res.locals.user;
    const [teachers,classes,lessons]=await Promise.all([repo.listTeachers(),repo.listClasses(),repo.listLessons()]);
    const visibleClasses=classes.filter(c=>canReadClass(res,c)),ids=new Set(visibleClasses.map(c=>c.id));
    const teacherUnits=user?.role==='coordenador'?await adminUnits():allowed;
    const visibleTeachers=teachers.filter(t=>{const units=[...new Set([...(t.unitId?[t.unitId]:[]),...(t.unitIds??[])])];return !teacherUnits||units.some(u=>teacherUnits.includes(u));});
    return {teachers:visibleTeachers.map(t=>({...t,payrollProfiles:t.payrollProfiles?.filter(p=>!allowed||allowed.includes(p.unitId)).map(p=>({...p,regencies:p.regencies.filter(g=>ids.has(g.classId))}))})),classes:visibleClasses,lessons:lessons.filter(l=>ids.has(l.classId))};
  }

  /** Recusa o acesso a um registro de outra unidade. */
  function assertUnitAccess(res: Response, unitId: number | undefined) {
    const allowed = visibleUnitIds(res);
    if (allowed && unitId !== undefined && !allowed.includes(unitId)) {
      throw new HttpError(403, 'wrong_unit', 'Este registro pertence a outra unidade.');
    }
  }

  async function requireTeacherAccess(res: Response, id: number, write = false) {
    const teacher = await repo.getTeacher(id);
    if (!teacher) throw new HttpError(404, 'not_found', 'Professor não encontrado.');
    const allowed = visibleUnitIds(res);
    const units = [...new Set([...(teacher.unitId ? [teacher.unitId] : []), ...(teacher.unitIds ?? [])])];
    const readUnits=res.locals.user?.role==='coordenador'&&!write?await adminUnits():allowed;
    if (readUnits && (!units.some((id) => readUnits.includes(id)) || (write && units.some((id) => !readUnits.includes(id))))) {
      throw new HttpError(403, 'wrong_unit', 'A administração gerencia professores compartilhados ou de outra unidade.');
    }
    return teacher;
  }

  function assertAdmin(res: Response) {
    if (res.locals.user?.role === 'coordenador') {
      throw new HttpError(403, 'admin_only', 'A administração gerencia os dados compartilhados entre unidades.');
    }
  }

  /** Devolve o registro já filtrado pela unidade de quem está logado. */
  const scopedTeachers = async (res: Response) => (await scopedData(res)).teachers;
  const scopedClasses = async (res: Response) => (await scopedData(res)).classes;
  const scopedLessons = async (res: Response) => (await scopedData(res)).lessons;

  // ---------------- Professores ----------------

  api.get('/units', async (_req, res) => {
    const units = await repo.listUnits();
    const allowed = visibleUnitIds(res);
    res.json(allowed ? units.filter((u) => allowed.includes(u.id)) : units);
  });

  api.post('/units', async (req, res) => {
    const user = res.locals.user as { role?: string } | undefined;
    if (user?.role !== 'admin') {
      throw new HttpError(403, 'admin_only', 'Somente a administração pode criar unidades.');
    }
    const input = parse(unitSchema, req.body);
    if (await repo.findUnitByCode(input.code)) {
      throw new HttpError(409, 'duplicate', 'Já existe uma unidade com esta sigla.', {
        fields: { code: `A sigla ${input.code} já está em uso.` },
      });
    }
    res.status(201).json(await repo.createUnit(input));
  });

  api.put('/units/:id', async (req, res) => {
    const id = idParam(req);
    if (!(await repo.getUnit(id))) throw new HttpError(404, 'not_found', 'Unidade não encontrada.');
    assertUnitWrite(res, id);
    const input = parse(unitSchema, req.body);
    const existing = await repo.findUnitByCode(input.code);
    if (existing && existing.id !== id) {
      throw new HttpError(409, 'duplicate', 'Já existe uma unidade com esta sigla.', {
        fields: { code: `A sigla ${input.code} já está em uso.` },
      });
    }
    res.json(await repo.updateUnit(id, input));
  });

  api.get('/teachers', async (_req, res) => {
    res.json(await scopedTeachers(res));
  });

  api.get('/teachers/:id', async (req, res) => {
    const teacher = (await scopedTeachers(res)).find((t) => t.id === idParam(req));
    if (!teacher) throw new HttpError(404, 'not_found', 'Professor não encontrado.');
    res.json(teacher);
  });

  async function assertTeacherCodeFree(code: string | null, ignoreId?: number) {
    if (!code) return;
    const existing = await repo.findTeacherByCode(code);
    if (existing && existing.id !== ignoreId) {
      throw new HttpError(409, 'duplicate', 'Já existe um professor com esta matrícula.', {
        fields: { code: `Matrícula já utilizada por ${existing.name}.` },
      });
    }
  }

  async function assertTeacherNameConfirmed(name:string,confirmed:boolean|undefined,ignoreId?:number,source:Repository=repo) {
    const fold=(value:string)=>value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');
    const exists=(await source.listTeachers()).some((teacher)=>teacher.id!==ignoreId&&fold(teacher.name)===fold(name));
    if(exists&&!confirmed)throw new HttpError(409,'duplicate_name','Já existe um cadastro com este nome. Confira o vínculo entre unidades antes de criar ou renomear. Só confirme outro cadastro se for uma pessoa diferente.',{fields:{name:'Confira o cadastro existente antes de confirmar um homônimo.'}});
  }

  api.post('/teachers', async (req, res) => {
    const input = parse(teacherSchema, req.body);
    // Coordenador cadastra professor apenas na própria unidade.
    const allowed = visibleUnitIds(res);
    if (allowed) {
      const principal = input.unitId ?? allowed[0];
      if (!allowed.includes(principal)) {
        throw new HttpError(403, 'wrong_unit', 'Você só pode cadastrar professores da sua unidade.');
      }
      input.unitId = principal;
      input.unitIds = input.unitIds.filter((id) => allowed.includes(id));
      if (!input.unitIds.length) input.unitIds = [principal];
    }
    await assertTeacherCodeFree(input.code);
    res.status(201).json(await db.transaction(async(tx)=>{
      const source=createRepository(tx);await source.lockLessons();await assertTeacherNameConfirmed(input.name,input.allowDuplicateName,undefined,source);return source.createTeacher(input);
    }));
  });

  // Coordenadores podem ajustar a atuação de professores da sua unidade, inclusive compartilhados.
  // Este endpoint não aceita nomes, unidades, dados pessoais, cargas ou horários.
  api.put('/teachers/:id/teaching', async (req, res) => {
    const id = idParam(req);
    const input = parse(teacherSchema.pick({ subjectIds: true, segments: true }).strict(), req.body);
    await requireTeacherAccess(res, id);
    await db.transaction(async tx => {
      const source = createRepository(tx);
      await source.lockLessons();
      const teacher = await source.getTeacher(id);
      if (!teacher) throw new HttpError(404, 'not_found', 'Professor não encontrado.');
      const allowed = visibleUnitIds(res);
      const units = [...(teacher.unitIds ?? []), ...(teacher.unitId ? [teacher.unitId] : [])];
      if (allowed && !units.some(unit => allowed.includes(unit))) {
        throw new HttpError(403, 'wrong_unit', 'Você pode ajustar as disciplinas dos professores que atuam na sua unidade.');
      }
      const subjects = await source.listSubjects();
      if (input.subjectIds.some(id => !subjects.some(subject => subject.id === id))) {
        throw new HttpError(422, 'not_found', 'Uma das disciplinas não está mais cadastrada. Atualize a página e confira a seleção.');
      }
      await source.setTeacherSubjects(id, input.subjectIds);
      await source.setTeacherSegments(id, input.segments);
    });
    res.json((await scopedTeachers(res)).find(teacher => teacher.id === id));
  });

  api.put('/teachers/:id', async (req, res) => {
    const id = idParam(req);
    const current = await requireTeacherAccess(res, id, true);
    const input = parse(teacherSchema, req.body);
    if (res.locals.user?.role === 'coordenador') {
      input.unitId = current.unitId;
      input.unitIds = current.unitIds?.length ? current.unitIds : current.unitId ? [current.unitId] : [];
    }
    await assertTeacherCodeFree(input.code,id);
    res.json(await db.transaction(async(tx)=>{
      const source=createRepository(tx);await source.lockLessons();const fresh=await source.getTeacher(id);
      const allowed=visibleUnitIds(res);
      if(allowed && fresh?.unitIds?.some((unit)=>!allowed.includes(unit)))throw new HttpError(403,'wrong_unit','A administração gerencia professores compartilhados.');
    if(input.unitIds.length) {
      const lessons=await source.listLessons();
      const classes=await source.listClasses();
      const assignments=await source.listAssignments();
      const protectedUnits=new Set([
        ...lessons.filter((l)=>l.teacherId===id).map((l)=>l.unitId),
        ...assignments.filter((a)=>a.teacherId===id).map((a)=>classes.find((c)=>c.id===a.classId)?.unitId),
        ...(fresh?.payrollProfiles ?? []).filter((p)=>p.regencies.length||p.references.length).map((p)=>p.unitId),
      ].filter((unit):unit is number=>unit!==undefined));
      if([...protectedUnits].some((unit)=>!input.unitIds.includes(unit)))throw new HttpError(422,'unit_in_use','Há aulas, atribuições ou cargas vinculadas à unidade que você tentou retirar. Mantenha esse vínculo ou revise esses registros antes.',{fields:{unitIds:'A unidade ainda possui informações deste professor. Nenhum horário foi removido.'}});
    }
      const foldName=(value:string)=>value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');
      if(foldName(input.name)!==foldName(fresh?.name??''))await assertTeacherNameConfirmed(input.name,input.allowDuplicateName,id,source);
      return source.updateTeacher(id,input);
    }));
  });

  api.get('/payroll-references',async(_req,res)=>{
    const allowed=visibleUnitIds(res);
    res.json((await repo.listPayrollReferences()).filter((r)=>!allowed||allowed.includes(r.unitId)));
  });
  // Criar e vincular é uma operação única: uma falha não deixa cadastro incompleto.
  api.post('/payroll-references/:id/create-teacher',async(req,res)=>{
    const id=idParam(req);
    if(req.body?.confirmed!==true)throw new HttpError(422,'confirmation_required','Confirme que o professor ainda não possui cadastro.');
    const created=await db.transaction(async(tx)=>{
      const scoped=createRepository(tx);await scoped.lockLessons();
      const reference=(await scoped.listPayrollReferences()).find((r)=>r.id===id);
      if(!reference)throw new HttpError(404,'not_found','Referência não encontrada.');
      assertUnitAccess(res,reference.unitId);
      if(reference.teacherId!==null)throw new HttpError(409,'already_confirmed','Esta referência já foi confirmada.');
      await assertTeacherNameConfirmed(reference.suppliedName,false,undefined,scoped);
      const input=parse(teacherSchema,{name:reference.suppliedName,unitId:reference.unitId,unitIds:[reference.unitId]});
      const teacher=await scoped.createTeacher(input);
      await scoped.setTeacherPayroll(teacher.id,{unitId:reference.unitId,references:reference.references,regencies:[]});
      await scoped.resolvePayrollReference(reference.id,teacher.id);
      return scoped.getTeacher(teacher.id);
    });
    res.status(201).json(created);
  });
  api.put('/payroll-references/:id/resolve',async(req,res)=>{
    const id=idParam(req),input=parse(resolvePayrollReferenceSchema,req.body);
    await db.transaction(async(tx)=>{
      const scoped=createRepository(tx);await scoped.lockLessons();
      const reference=(await scoped.listPayrollReferences()).find((r)=>r.id===id);
      if(!reference)throw new HttpError(404,'not_found','Referência não encontrada.');
      assertUnitAccess(res,reference.unitId);
      if(reference.teacherId!==null)throw new HttpError(409,'already_confirmed','Esta referência já foi confirmada. Edite a carga no cadastro do professor.');
      const teacher=await scoped.getTeacher(input.teacherId);
      if(!teacher || !(teacher.unitIds?.includes(reference.unitId)||teacher.unitId===reference.unitId))throw new HttpError(422,'wrong_unit','Escolha um professor cadastrado nesta unidade.');
      const existing=teacher.payrollProfiles?.find((p)=>p.unitId===reference.unitId);
      await scoped.setTeacherPayroll(teacher.id,{...existing,unitId:reference.unitId,references:reference.references,regencies:existing?.regencies ?? []});
      await scoped.resolvePayrollReference(id,teacher.id);
    });
    res.json({saved:true});
  });

  api.put('/teachers/payroll-hours/batch', async (req,res) => {
    const input = parse(payrollHoursBatchSchema, req.body);
    assertUnitAccess(res, input.unitId);
    const visibleTeacherIds = new Set((await scopedTeachers(res)).map((teacher) => teacher.id));
    await db.transaction(async (tx) => {
      const scoped = createRepository(tx);
      await scoped.lockLessons();
      const classList = await scoped.listClasses();
      const visibleIds = new Set(classList.filter((schoolClass) => schoolClass.unitId === input.unitId && canReadClass(res, schoolClass)).map((schoolClass) => schoolClass.id));
      for (const id of input.teacherIds) {
        await tx.query('SELECT id FROM teachers WHERE id = $1 FOR UPDATE', [id]);
        const teacher = await scoped.getTeacher(id);
        if (!teacher || !visibleTeacherIds.has(id) || !(teacher.unitIds ?? [teacher.unitId]).includes(input.unitId)) {
          throw new HttpError(422, 'wrong_teacher', 'Um dos professores não está disponível nesta unidade. Confira a seleção.');
        }
        const profile = teacher.payrollProfiles?.find((profile) => profile.unitId === input.unitId) ?? {unitId:input.unitId, references:[], regencies:[]};
        await scoped.setTeacherPayroll(id, {
          ...profile,
          defaultWeeklyMinutes: input.weeklyMinutes,
          regencies: profile.regencies.map((regency) => visibleIds.has(regency.classId) ? {...regency, weeklyMinutes: input.weeklyMinutes} : regency),
        });
      }
    });
    res.json({updated: input.teacherIds.length});
  });

  async function saveClassRegents(res: Response, assignments: {classId:number;teacherId?:number;teacherIds?:number[];weeklyMinutes?:number;enabled?:boolean}[]) {
    await db.transaction(async tx=>{
      const scoped=createRepository(tx);
      await scoped.lockLessons();
      for(const input of assignments) {
      const classId=input.classId;
      const schoolClass=await scoped.getClass(classId);
      if(!schoolClass)throw new HttpError(404,'not_found','Turma não encontrada.');
      assertClassAccess(res,schoolClass);
      assertUnitAccess(res,schoolClass.unitId!);
      const segment=academicClassSegment(schoolClass);
      if(segment!=='fund1'&&segment!=='infantil')throw new HttpError(422,'wrong_segment','Escolha uma turma de Educação Infantil ou Fundamental I.');
      const teacherIds=input.teacherIds??[input.teacherId!];
      for(const teacherId of teacherIds) {
      const teacher=await scoped.getTeacher(teacherId);
      if(!teacher||!teacher.active)throw new HttpError(422,'teacher','Escolha uma professora ou professor ativo.');
      if(!(teacher.unitIds??[teacher.unitId]).includes(schoolClass.unitId!))throw new HttpError(422,'wrong_unit','Escolha um professor desta unidade.');
      }
      // Troca atômica: o vínculo antigo sai do pagamento antes de ativar o novo.
      for(const other of await scoped.listTeachers()) {
        if(teacherIds.includes(other.id))continue;
        for(const profile of other.payrollProfiles??[]) {
          if(profile.unitId!==schoolClass.unitId||!profile.regencies.some(g=>g.classId===classId&&g.enabled!==false))continue;
          await scoped.setTeacherPayroll(other.id,{...profile,regencies:profile.regencies.map(g=>g.classId===classId?{...g,enabled:false}:g)});
        }
      }
      for(const teacherId of teacherIds) {
      const teacher=(await scoped.getTeacher(teacherId))!;
      const profile=teacher.payrollProfiles?.find(p=>p.unitId===schoolClass.unitId)??{unitId:schoolClass.unitId!,references:[],regencies:[]};
      const existingRegency=profile.regencies.find(g=>g.classId===classId);
      await scoped.setTeacherPayroll(teacher.id,{...profile,regencies:[...profile.regencies.filter(g=>g.classId!==classId),{classId,segment,weekdays:existingRegency?.weekdays??[1,2,3,4,5],weeklyMinutes:input.weeklyMinutes??(segment==='infantil'?1200:1350),enabled:input.enabled!==false}]});
      }
      }
    });
  }
  api.put('/classes/:id/regent', async (req,res) => {
    const input=parse(z.object({teacherId:z.number().int().positive()}),req.body);
    await saveClassRegents(res,[{classId:idParam(req),teacherId:input.teacherId}]);
    res.json({success:true});
  });
  api.post('/classes/regents/batch',async(req,res)=>{
    const input=parse(z.object({assignments:z.array(z.object({classId:z.number().int().positive(),teacherId:z.number().int().positive().optional(),weeklyMinutes:z.number().int().min(1).max(10080).optional(),enabled:z.boolean().optional(),teacherIds:z.array(z.number().int().positive()).max(50).refine(ids=>new Set(ids).size===ids.length).optional()}).refine(row=>Boolean(row.teacherId)!==Boolean(row.teacherIds),'Escolha os professores da turma.')).min(1).max(200).refine(rows=>new Set(rows.map(row=>row.classId)).size===rows.length,'Cada turma só pode aparecer uma vez.')}),req.body);
    await saveClassRegents(res,input.assignments);
    res.json({success:true,updated:input.assignments.length});
  });

  api.put('/teachers/:id/payroll', async (req,res) => {
    const id = idParam(req);
    const input = parse(teacherPayrollSchema,req.body);
    await db.transaction(async (tx) => {
      const scoped = createRepository(tx);
      await scoped.lockLessons();
      await tx.query('SELECT id FROM teachers WHERE id = $1 FOR UPDATE',[id]);
      const teacher = await scoped.getTeacher(id);
      if(!teacher)throw new HttpError(404,'not_found','Professor não encontrado.');
      assertUnitAccess(res,input.unitId);
      const unitIds = teacher.unitIds?.length ? teacher.unitIds : teacher.unitId ? [teacher.unitId] : [];
      if(!unitIds.includes(input.unitId))throw new HttpError(422,'wrong_unit','Este professor não atua nesta unidade.');
      for(const regency of input.regencies) {
        const schoolClass = await scoped.getClass(regency.classId);
        if(!schoolClass || schoolClass.unitId !== input.unitId)throw new HttpError(422,'wrong_unit','A regência precisa ser de uma turma desta unidade.');
        assertClassAccess(res,schoolClass);
        regency.segment=academicClassSegment(schoolClass)??regency.segment;
        const alreadyActive=teacher.payrollProfiles?.some(p=>p.unitId===input.unitId&&p.regencies.some(r=>r.classId===regency.classId&&r.enabled!==false));
        const others = await scoped.listTeachers();
        if(!alreadyActive && regency.enabled!==false && others.some((other)=>other.id!==id && other.payrollProfiles?.some((p)=>p.unitId===input.unitId && p.regencies.some((r)=>r.enabled!==false && r.classId===regency.classId))))throw new HttpError(409,'regency_exists','Esta turma já possui regente. Abra Gerenciar regentes, remova o nome antigo e adicione o novo.');
      }
      const classList=await scoped.listClasses();
      const hidden=teacher.payrollProfiles?.find(p=>p.unitId===input.unitId)?.regencies.filter(g=>{const c=classList.find(c=>c.id===g.classId);return c&&!canReadClass(res,c);})??[];
      await scoped.setTeacherPayroll(id,{...input,regencies:[...hidden,...input.regencies]});
    });
    res.json((await scopedTeachers(res)).find((teacher)=>teacher.id===id));
  });

  api.patch('/teachers/:id/status', async (req, res) => {
    const id = idParam(req);
    await requireTeacherAccess(res, id, true);
    const { active } = parse(statusSchema, req.body);
    res.json(await repo.setTeacherActive(id, active));
  });

  api.delete('/teachers/:id', async (req, res) => {
    const id = idParam(req);
    const teacher = await requireTeacherAccess(res, id, true);
    const lessonCount = await repo.countLessonsBy('teacher_id', id);
    const withLessons = req.query.withLessons === 'true';
    if (lessonCount > 0 && !withLessons) {
      throw new HttpError(409, 'has_lessons', `${teacher.name} possui ${lessonCount} aula(s) no quadro.`, {
        details: { lessonCount },
      });
    }
    await db.transaction((tx) => createRepository(tx).deleteTeacher(id, withLessons));
    res.status(204).end();
  });

  // ---------------- Dias e horários do professor na escola ----------------
  api.put('/teachers/:id/availability', async (req, res) => {
    const id = idParam(req);
    await requireTeacherAccess(res, id, true);
    const input = parse(availabilitySchema, req.body);
    await db.transaction((tx) => createRepository(tx).setTeacherAvailability(id, input));
    res.json(await repo.getTeacher(id));
  });

  // ---------------- Fotos dos professores ----------------
  api.get('/teachers/:id/photo', async (req, res) => {
    const id = idParam(req);
    await requireTeacherAccess(res, id);
    const photo = await repo.getTeacherPhoto(id);
    if (!photo) throw new HttpError(404, 'not_found', 'Este professor não tem foto.');
    // O endereço da foto muda a cada troca (?v=data), então ela pode ficar em cache no navegador.
    res.setHeader('Cache-Control', req.query.v ? 'private, max-age=31536000, immutable' : 'private, no-cache');
    res.setHeader('ETag', `"${Date.parse(photo.updatedAt)}"`);
    res.type(photo.mime).send(photo.data);
  });

  api.put('/teachers/:id/photo', async (req, res) => {
    const id = idParam(req);
    await requireTeacherAccess(res, id, true);
    const { mime, data } = decodePhoto(req.body?.dataUrl);
    await repo.setTeacherPhoto(id, mime, data);
    res.json(await repo.getTeacher(id));
  });

  api.delete('/teachers/:id/photo', async (req, res) => {
    const id = idParam(req);
    await requireTeacherAccess(res, id, true);
    await repo.deleteTeacherPhoto(id);
    res.json(await repo.getTeacher(id));
  });

  // ---------------- Turmas ----------------
  api.get('/classes', async (_req, res) => {
    res.json(await scopedClasses(res));
  });

  api.get('/classes/:id', async (req, res) => {
    const id = idParam(req);
    assertClassAccess(res,await repo.getClass(id));
    const schoolClass = await repo.getClass(id);
    if (!schoolClass) throw new HttpError(404, 'not_found', 'Turma não encontrada.');
    res.json(schoolClass);
  });

  async function assertClassNameFree(name: string, ignoreId?: number) {
    const existing = await repo.findClassByName(name);
    if (existing && existing.id !== ignoreId) {
      throw new HttpError(409, 'duplicate', 'Já existe uma turma com esta identificação.', {
        fields: { name: `Já existe a turma "${existing.name}". Use uma identificação diferente.` },
      });
    }
  }

  api.post('/classes', async (req, res) => {
    const input = parse(classSchema, req.body);
    const allowed = visibleUnitIds(res);
    if (allowed) {
      if (input.unitId !== undefined && !allowed.includes(input.unitId)) {
        throw new HttpError(403, 'wrong_unit', 'Você só pode cadastrar turmas da sua unidade.');
      }
      input.unitId = input.unitId ?? allowed[0];
    }
    assertClassAccess(res,input);
    await assertClassNameFree(input.name);
    res.status(201).json(await repo.createClass(input));
  });

  api.put('/classes/:id', async (req, res) => {
    const id = idParam(req);
    const currentClass = await repo.getClass(id);
    if (!currentClass) throw new HttpError(404, 'not_found', 'Turma não encontrada.');
    const input = parse(classSchema, req.body);
    // Coordenador edita só turmas da sua unidade e não transfere a turma de unidade.
    const allowed = visibleUnitIds(res);
    if (allowed) {
      if (currentClass.unitId !== undefined && !allowed.includes(currentClass.unitId)) {
        throw new HttpError(403, 'wrong_unit', 'Esta turma pertence a outra unidade.');
      }
      input.unitId = currentClass.unitId;
    }
    assertClassAccess(res,currentClass);
    assertClassAccess(res,input);
    await assertClassNameFree(input.name, id);
    res.json(await db.transaction(async tx=>{
      const scoped=createRepository(tx);
      await scoped.lockLessons();
      return scoped.updateClass(id,input);
    }));
  });

  api.patch('/classes/:id/status', async (req, res) => {
    const id = idParam(req);
    const schoolClass = await repo.getClass(id);
    if (!schoolClass) throw new HttpError(404, 'not_found', 'Turma não encontrada.');
    assertClassAccess(res, schoolClass);
    const { active } = parse(statusSchema, req.body);
    res.json(await repo.setClassActive(id, active));
  });

  api.delete('/classes/:id', async (req, res) => {
    const id = idParam(req);
    const schoolClass = await repo.getClass(id);
    if (!schoolClass) throw new HttpError(404, 'not_found', 'Turma não encontrada.');
    assertClassAccess(res, schoolClass);
    const lessonCount = await repo.countLessonsBy('class_id', id);
    const withLessons = req.query.withLessons === 'true';
    if (lessonCount > 0 && !withLessons) {
      throw new HttpError(409, 'has_lessons', `A turma ${schoolClass.name} possui ${lessonCount} aula(s) no quadro.`, {
        details: { lessonCount },
      });
    }
    await db.transaction((tx) => createRepository(tx).deleteClass(id, withLessons));
    res.status(204).end();
  });

  // ---------------- Disciplinas ----------------
  api.get('/subjects', async (_req, res) => {
    res.json(await repo.listSubjects());
  });

  async function assertSubjectNameFree(name: string, ignoreId?: number) {
    const existing = await repo.findSubjectByName(name);
    if (existing && existing.id !== ignoreId) {
      throw new HttpError(409, 'duplicate', 'Esta disciplina já está cadastrada.', {
        fields: { name: `A disciplina "${existing.name}" já existe.` },
      });
    }
  }

  api.post('/subjects', async (req, res) => {
    assertAdmin(res);
    const input = parse(subjectSchema, req.body);
    await assertSubjectNameFree(input.name);
    res.status(201).json(await repo.createSubject(input));
  });

  api.put('/subjects/:id', async (req, res) => {
    assertAdmin(res);
    const id = idParam(req);
    if (!(await repo.getSubject(id))) throw new HttpError(404, 'not_found', 'Disciplina não encontrada.');
    const input = parse(subjectSchema, req.body);
    await assertSubjectNameFree(input.name, id);
    res.json(await repo.updateSubject(id, input));
  });

  api.delete('/subjects/:id', async (req, res) => {
    assertAdmin(res);
    const id = idParam(req);
    const subject = await repo.getSubject(id);
    if (!subject) throw new HttpError(404, 'not_found', 'Disciplina não encontrada.');
    const lessonCount = await repo.countLessonsBy('subject_id', id);
    const detach = req.query.detachLessons === 'true';
    if (lessonCount > 0 && !detach) {
      throw new HttpError(409, 'has_lessons', `${subject.name} está em ${lessonCount} aula(s).`, { details: { lessonCount } });
    }
    await db.transaction((tx) => createRepository(tx).deleteSubject(id, detach));
    res.status(204).end();
  });

  // ---------------- Períodos e configurações ----------------
  api.get('/periods', async (_req, res) => {
    res.json(await repo.listPeriods());
  });

  api.put('/periods/:shift', async (req, res) => {
    assertAdmin(res);
    const shift = parse(shiftParamSchema, req.params.shift);
    const input = parse(periodsReplaceSchema, req.body);
    // As aulas guardam seus próprios horários: alterar períodos nunca modifica ou remove aulas.
    await db.transaction((tx) => createRepository(tx).replacePeriods(shift, input));
    res.json(await repo.listPeriods());
  });

  installAcademicRules(api,db,{visible:visibleUnitIds,classes:async(res)=>new Set((await scopedClasses(res)).map(c=>c.id)),assertClass:async(res,id,tx)=>assertClassAccess(res,await (tx?createRepository(tx):repo).getClass(id)),assert:(res,unitId)=>assertUnitAccess(res,unitId),error:(status,code,message)=>new HttpError(status,code,message)});

  api.get('/settings', async (_req, res) => {
    res.json(await repo.getSettings());
  });

  api.put('/settings', async (req, res) => {
    assertAdmin(res);
    const input = parse(settingsSchema, req.body);
    await db.transaction((tx) => createRepository(tx).updateSettings(input));
    res.json(await repo.getSettings());
  });

  // ---------------- Leitura em lote ----------------
  // Uma única requisição para vários conjuntos de dados (a interface agrupa as consultas feitas juntas).
  const RESOURCES = {
    teachers: (res: Response) => scopedTeachers(res),
    classes: (res: Response) => scopedClasses(res),
    subjects: () => repo.listSubjects(),
    periods: () => repo.listPeriods(),
    settings: () => repo.getSettings(),
    lessons: (res: Response) => scopedLessons(res),
    assignments: async (res: Response) => {
      const [assignments, classes] = await Promise.all([repo.listAssignments(), scopedClasses(res)]);
      const ids = new Set(classes.map((c) => c.id));
      return assignments.filter((a) => ids.has(a.classId));
    },
  } as const;
  type Resource = keyof typeof RESOURCES;

  api.get('/data', async (req, res) => {
    const names = String(req.query.include ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const unknown = names.filter((n) => !(n in RESOURCES));
    if (names.length === 0 || unknown.length) {
      throw new HttpError(400, 'invalid_include', `Conjuntos de dados inválidos: ${unknown.join(', ') || '(nenhum)'}.`);
    }
    const unique = [...new Set(names)] as Resource[];
    const values = await Promise.all(unique.map((n) => (RESOURCES[n] as (res: Response) => Promise<unknown>)(res)));
    res.json(Object.fromEntries(unique.map((n, i) => [n, values[i]])));
  });

  // ---------------- Aulas ----------------
  api.get('/lessons', async (_req, res) => {
    res.json(await scopedLessons(res));
  });

  async function validateOrThrow(res: Response, tx: Repository, input: LessonInput, id?: number) {
    const [lessons, teachers, classes, subjects, settings, periods] = await Promise.all([
      tx.listLessons(),
      tx.listTeachers(),
      tx.listClasses(),
      tx.listSubjects(),
      tx.getSettings(),
      tx.listPeriods(),
    ]);
    const schoolClass = classes.find((c) => c.id === input.classId);
    assertClassAccess(res,schoolClass);
    const issues = validateLesson({ ...input, id }, { lessons, teachers, classes, subjects, settings, periods });
    const allowed = visibleUnitIds(res);
    if (allowed) {
      for (const issue of issues) {
        const other = lessons.find((lesson) => lesson.id === issue.relatedLessonId);
        if (other && !canReadClass(res,classes.find(c=>c.id===other.classId)!)) {
          const unit = other.unitId===undefined?undefined:await tx.getUnit(other.unitId);
          issue.message = `${teachers.find((item) => item.id === input.teacherId)?.name ?? 'Este professor'} já tem aula neste horário em ${unit?.name ?? 'outra unidade'}: ${WEEKDAY_LABEL[other.weekday].toLowerCase()}, ${other.start}–${other.end}. Escolha outro tempo.`;
          issue.hint = 'Escolha outro horário ou outro professor.';
          delete issue.relatedLessonId;
        }
      }
    }

    // Professor compartilhado: a aula só entra na unidade em que ele atua. É a mesma regra do gatilho
    // do banco, mas aqui com uma mensagem que explica o que fazer.
    const teacher = teachers.find((t) => t.id === input.teacherId);
    if (schoolClass?.unitId && teacher) {
      const unitIds = await tx.teacherUnitIds(teacher.id);
      if (unitIds.length && !unitIds.includes(schoolClass.unitId)) {
        issues.push({
          code: 'teacher-other-unit',
          severity: 'error',
          message: `${teacher.name} não atua na unidade desta turma.`,
          hint: 'Inclua esta unidade nos dados do professor (página do professor) ou escolha outro professor.',
        });
      }
    }

    if (hasBlockingIssues(issues)) {
      throw new HttpError(409, 'lesson_conflict', 'A aula não pode ser salva por causa de conflitos.', { issues });
    }
    return issues;
  }

  /** Valida e grava a aula na mesma transação, com as gravações de aulas serializadas. */
  async function writeLesson<T>(fn: (tx: Repository) => Promise<T>): Promise<T> {
    try {
      return await db.transaction(async (handle) => {
        const tx = createRepository(handle);
        await tx.lockLessons();
        return fn(tx);
      });
    } catch (error) {
      if (isOverlapError(error)) {
        throw new HttpError(409, 'lesson_conflict', 'Já existe uma aula sobreposta para este professor ou turma.');
      }
      if (isUnitError(error)) {
        throw new HttpError(
          409,
          'teacher_not_in_unit',
          'Este professor não atua na unidade desta turma. Inclua a unidade nos dados do professor antes de lançar a aula.',
        );
      }
      throw error;
    }
  }

  api.post('/lessons', async (req, res) => {
    const input = parse(lessonSchema, req.body);
    const result = await writeLesson(async (tx) => {
      const warnings = await validateOrThrow(res, tx, input);
      return { lesson: await tx.createLesson(input), warnings };
    });
    res.status(201).json(result);
  });

  /** Coordenador só mexe nas aulas da própria unidade (aula inexistente segue o fluxo normal de "não encontrada"). */
  async function assertLessonUnit(res: Response, lessonId: number) {
    const allowed = visibleUnitIds(res);
    if (!allowed) return;
    const lesson = await repo.getLesson(lessonId);
    if (!lesson) return;
    assertClassAccess(res,await repo.getClass(lesson.classId));
    if (lesson.unitId !== undefined && !allowed.includes(lesson.unitId)) {
      throw new HttpError(403, 'wrong_unit', 'Esta aula pertence a outra unidade.');
    }
  }

  api.put('/lessons/:id', async (req, res) => {
    const id = idParam(req);
    if (!(await repo.getLesson(id))) throw new HttpError(404, 'not_found', 'Aula não encontrada.');
    await assertLessonUnit(res, id);
    const input = parse(lessonSchema, req.body);
    const result = await writeLesson(async (tx) => {
      const previous = await tx.getLesson(id);
      const warnings = await validateOrThrow(res, tx, input, id);
      const lesson = (await tx.updateLesson(id, input))!;
      if (previous && (previous.teacherId !== lesson.teacherId || previous.classId !== lesson.classId)) {
        await tx.disableDetachedRegency(previous.teacherId,previous.classId);
      }
      return {lesson,warnings};
    });
    res.json(result);
  });

  // Reorganização do quadro: tudo ou nada, validando cada passo sobre o quadro já atualizado pelos anteriores.
  api.post('/lessons/batch', async (req, res) => {
    const batch = parse(lessonBatchSchema, req.body);
    if (!batch.removeIds.length && !batch.updates.length && !batch.creates.length) {
      throw new HttpError(422, 'empty_batch', 'Nenhuma alteração para aplicar.');
    }
    for (const id of batch.removeIds) await assertLessonUnit(res, id);
    for (const update of batch.updates) await assertLessonUnit(res, update.id);
    const result = await writeLesson(async (tx) => {
      const previous = await Promise.all([...batch.removeIds,...batch.updates.map(update=>update.id)].map(id=>tx.getLesson(id)));
      for (const id of batch.removeIds) {
        if (!(await tx.deleteLesson(id))) throw new HttpError(409, 'stale', 'Uma das aulas foi alterada por outra pessoa. Feche e abra o quadro novamente.');
      }
      const updated = [];
      for (const { id, input } of batch.updates) {
        if (!(await tx.getLesson(id))) throw new HttpError(409, 'stale', 'Uma das aulas foi alterada por outra pessoa. Feche e abra o quadro novamente.');
        await validateOrThrow(res, tx, input, id);
        updated.push((await tx.updateLesson(id, input))!);
      }
      const created = [];
      for (const input of batch.creates) {
        await validateOrThrow(res, tx, input);
        created.push(await tx.createLesson(input));
      }
      // Só reconcilia depois de aplicar todo o lote: uma troca não desativa
      // a carga de quem continua na turma ao fim da operação.
      for (const lesson of previous) if (lesson) await tx.disableDetachedRegency(lesson.teacherId,lesson.classId);
      return { removed: batch.removeIds.length, updated, created };
    });
    res.json(result);
  });

  api.delete('/lessons/:id', async (req, res) => {
    const id = idParam(req);
    await assertLessonUnit(res, id);
    await writeLesson(async tx => {
      const previous = await tx.getLesson(id);
      if (!previous || !(await tx.deleteLesson(id))) throw new HttpError(404,'not_found','Aula não encontrada.');
      await tx.disableDetachedRegency(previous.teacherId,previous.classId);
    });
    res.status(204).end();
  });

  // ---------------- Atribuição de aulas ----------------
  api.get('/assignments', async (_req, res) => {
    const [assignments, classes] = await Promise.all([repo.listAssignments(), scopedClasses(res)]);
    const ids = new Set(classes.map((c) => c.id));
    res.json(assignments.filter((a) => ids.has(a.classId)));
  });

  api.post('/assignments/reconcile', async (req, res) => {
    const input = parse(assignmentReviewSchema, req.body);
    const keys = input.items.map(a => `${a.classId}:${a.subjectId}`);
    if (new Set(keys).size !== keys.length) throw new HttpError(422, 'duplicate', 'Selecione cada turma e disciplina apenas uma vez.');
    await db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [LESSON_LOCK_KEY]);
      // A conferência e a gravação usam a mesma versão dos dados, inclusive contra edições manuais.
      if (tx.kind === 'cloud') await tx.exec('LOCK TABLE assignments, lessons, periods, classes, teachers, teacher_units, subjects IN SHARE ROW EXCLUSIVE MODE');
      const repository = createRepository(tx);
      const classes = await repository.listClasses();
      for (const item of input.items) {
        const schoolClass = classes.find(c => c.id === item.classId);
        if (!schoolClass) throw new HttpError(409, 'stale', 'Uma turma deixou de existir. Reabra a revisão para conferir a grade atual.');
        assertClassAccess(res, schoolClass);
      }
      const suggestions = reviewAssignments({ classes, teachers: await repository.listTeachers(), subjects: await repository.listSubjects(),
        lessons: await repository.listLessons(), periods: await repository.listPeriods(), assignments: await repository.listAssignments() });
      for (const item of input.items) {
        const suggestion = suggestions.find(s => s.classId === item.classId && s.subjectId === item.subjectId);
        if (!suggestion || suggestion.expected !== item.expected || suggestion.teacherId !== item.teacherId)
          throw new HttpError(409, 'stale', 'A grade ou as atribuições mudaram desde a revisão. Feche e reabra a revisão para conferir os dados atuais. Nada deste lote foi salvo.');
        if (suggestion.status === 'blocked') throw new HttpError(409, 'assignment_conflict', suggestion.reason!);
      }
      await repository.applyAssignments({ upserts: input.items.map(({ expected: _expected, ...item }) => item), removes: [] });
    });
    const visible = new Set((await scopedClasses(res)).map(c => c.id));
    res.json((await repo.listAssignments()).filter(a => visible.has(a.classId)));
  });

  api.post('/assignments/batch', async (req, res) => {
    const batch = parse(assignmentBatchSchema, req.body);
    if (!batch.upserts.length && !batch.removes.length) throw new HttpError(422, 'empty_batch', 'Nenhuma alteração para aplicar.');
    const keys = batch.upserts.map((a) => `${a.classId}:${a.subjectId}`);
    if (new Set(keys).size !== keys.length) {
      throw new HttpError(422, 'duplicate', 'A mesma disciplina aparece duas vezes para uma turma. Cada turma tem um professor por disciplina.');
    }
    const [teachers, classes, subjects] = await Promise.all([repo.listTeachers(), repo.listClasses(), repo.listSubjects()]);
    for (const { classId } of [...batch.upserts, ...batch.removes]) {
      assertClassAccess(res,classes.find((c)=>c.id===classId));
    }
    for (const a of batch.upserts) {
      const schoolClass = classes.find((c) => c.id === a.classId);
      const teacher = teachers.find((t) => t.id === a.teacherId);
      if (teacher && schoolClass?.unitId && ![teacher.unitId, ...(teacher.unitIds ?? [])].includes(schoolClass.unitId)) {
        throw new HttpError(403, 'wrong_unit', 'O professor não atua na unidade desta turma.');
      }
      if (!teachers.some((t) => t.id === a.teacherId)) throw new HttpError(422, 'not_found', 'Um dos professores não existe mais. Atualize a página.');
      if (!classes.some((c) => c.id === a.classId)) throw new HttpError(422, 'not_found', 'Uma das turmas não existe mais. Atualize a página.');
      if (!subjects.some((s) => s.id === a.subjectId)) throw new HttpError(422, 'not_found', 'Uma das disciplinas não existe mais. Atualize a página.');
    }
    await db.transaction((tx) => createRepository(tx).applyAssignments(batch));
    const classIds = new Set(classes.filter((c)=>canReadClass(res,c)).map((c) => c.id));
    res.json((await repo.listAssignments()).filter((a) => classIds.has(a.classId)));
  });

  // ---------------- Importação de planilhas ----------------
  api.post('/import/:kind', async (req, res) => {
    const kind = req.params.kind as ImportKind;
    if (!(IMPORT_KINDS as readonly string[]).includes(kind)) throw new HttpError(404, 'not_found', 'Tipo de importação desconhecido.');
    if (kind !== 'assignments') assertAdmin(res);
    const request = parse(importRequestSchema, req.body);
    try {
      res.json(await runImport(db, kind, request, kind === 'assignments' ? visibleUnitIds(res) : null,kind==='assignments'?(await scopedClasses(res)).map(c=>c.id):null));
    } catch (error) {
      if (error instanceof ImportFailure) throw new HttpError(422, 'import_failed', error.message);
      throw error;
    }
  });

  api.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Recurso não encontrado.')));

  app.use('/api', api);

  if (options.staticDir && existsSync(join(options.staticDir, 'index.html'))) {
    const dir = options.staticDir;
    app.use(express.static(dir, { index: false, maxAge: '1h' }));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(join(dir, 'index.html'));
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AuthError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message, ...error.extra } });
      return;
    }
    if (error instanceof SyntaxError && 'body' in error) {
      res.status(400).json({ error: { code: 'bad_request', message: 'Requisição inválida.' } });
      return;
    }
    if ((error as { type?: string } | null)?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'too_large', message: 'O arquivo é grande demais. Divida a planilha em partes menores.' } });
      return;
    }
    if (isUniqueError(error)) {
      res.status(409).json({ error: { code: 'duplicate', message: 'Já existe um registro com estes dados.' } });
      return;
    }
    if (isConnectionError(error)) {
      console.error('[SEICE] Banco de dados indisponível:', (error as Error).message);
      res.status(503).json({
        error: { code: 'database_unavailable', message: 'Não foi possível acessar o banco de dados na nuvem. Verifique a conexão com a internet e tente novamente.' },
      });
      return;
    }
    console.error('[SEICE] Erro inesperado:', error);
    res.status(500).json({ error: { code: 'internal', message: 'Não foi possível concluir a operação. Tente novamente.' } });
  });

  return { app, repo };
}
