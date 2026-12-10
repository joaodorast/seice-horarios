import { z } from 'zod';
import { CLASS_SHIFTS, SHIFT_KEYS, SUBJECT_COLORS, WEEKDAYS } from './types.js';
import { SEGMENT_KEYS, type SegmentKey } from './segments.js';
import { TIME_PATTERN, toMinutes } from './time.js';
import { MAX_IMPORT_ROWS } from './import.js';

function optionalText(max: number, label: string) {
  return z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => {
      const t = (v ?? '').trim();
      return t === '' ? null : t;
    })
    .pipe(z.string().max(max, { error: `${label} pode ter no máximo ${max} caracteres.` }).nullable());
}

const requiredText = (max: number, label: string, min = 1) =>
  z
    .string({ error: `Informe ${label}.` })
    .trim()
    .min(min, { error: min > 1 ? `${capitalize(label)} deve ter pelo menos ${min} caracteres.` : `Informe ${label}.` })
    .max(max, { error: `${capitalize(label)} pode ter no máximo ${max} caracteres.` });

function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const time = (label: string) =>
  z.string({ error: `Informe o horário de ${label}.` }).regex(TIME_PATTERN, { error: `Horário de ${label} inválido (use HH:MM).` });

/** Segmentos em que o professor leciona (um ou mais). */
const segments = z
  .array(z.enum(SEGMENT_KEYS))
  .max(SEGMENT_KEYS.length, { error: 'Selecione os segmentos em que o professor leciona.' })
  .default([])
  .transform((list) => SEGMENT_KEYS.filter((s) => list.includes(s)) as SegmentKey[]);

/** Unidades em que o professor atua (uma ou mais). */
const unitIds = z
  .array(z.coerce.number().int().positive())
  .max(10, { error: 'Selecione no máximo 10 unidades.' })
  .default([])
  .transform((ids) => [...new Set(ids)].sort((a, b) => a - b));

export const teacherSchema = z.object({
  allowDuplicateName:z.boolean().optional(),
  name: requiredText(120, 'o nome completo', 3),
  code: optionalText(30, 'A matrícula'),
  area: optionalText(80, 'A área de atuação'),
  phone: optionalText(20, 'O telefone').refine(
    (v) => v === null || (/^[\d\s()+-]+$/.test(v) && v.replace(/\D/g, '').length >= 8),
    { error: 'Informe um telefone válido, com DDD. Ex.: (21) 99999-0000.' },
  ),
  notes: optionalText(1000, 'As observações'),
  active: z.boolean().default(true),
  /** Unidade principal (a primeira da lista de unidades do professor). */
  unitId: z.coerce.number().int().positive().optional(),
  /** Unidades em que o professor atua. Vazio: a unidade principal. */
  unitIds,
  /** Segmentos em que leciona. */
  segments,
  /** Disciplinas que o professor leciona. */
  subjectIds: z
    .array(z.number().int().positive())
    .max(30, { error: 'Selecione no máximo 30 disciplinas.' })
    .default([])
    .transform((ids) => [...new Set(ids)].sort((a, b) => a - b)),
});
export type TeacherInput = z.output<typeof teacherSchema>;
export type TeacherFormValues = z.input<typeof teacherSchema>;

export const classSchema = z.object({
  name: requiredText(40, 'a identificação da turma'),
  grade: requiredText(60, 'o ano, série ou etapa'),
  shift: z.enum(CLASS_SHIFTS, { error: 'Selecione o turno.' }),
  unitId: z.coerce.number().int().positive().optional(),
  notes: optionalText(1000, 'As observações'),
  active: z.boolean().default(true),
});
export type ClassInput = z.output<typeof classSchema>;
export type ClassFormValues = z.input<typeof classSchema>;

export const subjectSchema = z.object({
  workloadKind: z.enum(['auto','regular','technical']).optional(),
  name: requiredText(60, 'o nome da disciplina'),
  color: z.enum(SUBJECT_COLORS).default('slate'),
  /** Segmentos em que a disciplina aparece. Vazio: em todos. */
  segments: z
    .array(z.enum(SEGMENT_KEYS))
    .max(SEGMENT_KEYS.length)
    .default([])
    .transform((list) => SEGMENT_KEYS.filter((s) => list.includes(s)) as SegmentKey[]),
});
export type SubjectInput = z.output<typeof subjectSchema>;

export const statusSchema = z.object({ active: z.boolean() });

export const unitSchema = z.object({
  code: z
    .string({ error: 'Informe a sigla da unidade.' })
    .trim()
    .min(2, { error: 'A sigla deve ter pelo menos 2 letras.' })
    .max(8, { error: 'A sigla pode ter no máximo 8 caracteres.' })
    .transform((v) => v.toUpperCase()),
  name: requiredText(80, 'o nome da unidade', 3),
  city: optionalText(80, 'A cidade'),
  active: z.boolean().default(true),
});
export type UnitInput = z.output<typeof unitSchema>;

const weekday = z.coerce
  .number()
  .int()
  .refine((v): v is (typeof WEEKDAYS)[number] => (WEEKDAYS as readonly number[]).includes(v), { error: 'Dia da semana inválido.' });

export const lessonSchema = z
  .object({
    teacherId: z.coerce.number({ error: 'Selecione o professor.' }).int().positive({ error: 'Selecione o professor.' }).nullable(),
    workloadKind: z.enum(['auto','regular','technical','excluded']).optional(),
    classId: z.coerce.number({ error: 'Selecione a turma.' }).int().positive({ error: 'Selecione a turma.' }),
    subjectId: z
      .union([z.coerce.number().int().positive(), z.null(), z.literal('')])
      .optional()
      .transform((v) => (v === '' || v === undefined ? null : v)),
    weekday,
    start: time('início'),
    end: time('término'),
    notes: optionalText(500, 'As observações'),
  })
  .superRefine((v, ctx) => {
    if (TIME_PATTERN.test(v.start) && TIME_PATTERN.test(v.end) && toMinutes(v.end) <= toMinutes(v.start)) {
      ctx.addIssue({ code: 'custom', path: ['end'], message: 'O término deve ser depois do início.' });
    }
  });
export type LessonInput = z.output<typeof lessonSchema>;

/**
 * Reorganização do quadro numa única operação (ex.: substituir uma aula, trocar horários ou passar uma aula
 * para outro professor). Ordem de aplicação: remoções, alterações e, por fim, novas aulas.
 */
export const lessonBatchSchema = z.object({
  removeIds: z.array(z.number().int().positive()).max(20).default([]),
  updates: z.array(z.object({ id: z.number().int().positive(), input: lessonSchema })).max(20).default([]),
  creates: z.array(lessonSchema).max(20).default([]),
});
export type LessonBatchInput = z.output<typeof lessonBatchSchema>;

/** Dias e horários do professor na escola. Intervalos do mesmo dia que se encostam ou se cruzam são unidos. */
export const availabilitySchema = z.object({
  slots: z
    .array(
      z
        .object({ weekday, start: time('chegada'), end: time('saída') })
        .refine((v) => !TIME_PATTERN.test(v.start) || !TIME_PATTERN.test(v.end) || toMinutes(v.end) > toMinutes(v.start), {
          error: 'A saída precisa ser depois da chegada.',
          path: ['end'],
        }),
    )
    .max(42, { error: 'Intervalos demais.' }),
});
export type AvailabilityInput = z.output<typeof availabilitySchema>;

const positiveId = (what: string) => z.coerce.number({ error: `Selecione ${what}.` }).int().positive({ error: `Selecione ${what}.` });

export const assignmentSchema = z.object({
  teacherId: positiveId('o professor'),
  classId: positiveId('a turma'),
  subjectId: positiveId('a disciplina'),
  weeklyLessons: z.coerce
    .number({ error: 'Informe quantas aulas por semana.' })
    .int({ error: 'Use um número inteiro de aulas.' })
    .min(1, { error: 'Pelo menos 1 aula por semana.' })
    .max(40, { error: 'No máximo 40 aulas por semana.' }),
});
export type AssignmentInput = z.output<typeof assignmentSchema>;

/** Gravação de várias atribuições de uma vez. Cada turma tem um professor por disciplina. */
export const assignmentBatchSchema = z.object({
  upserts: z.array(assignmentSchema).max(500).default([]),
  removes: z.array(z.object({ classId: positiveId('a turma'), subjectId: positiveId('a disciplina') })).max(500).default([]),
});
export type AssignmentBatchInput = z.output<typeof assignmentBatchSchema>;

/** Revisão explícita: somente atribuições derivadas de uma grade que não mudou. */
export const assignmentReviewSchema = z.object({
  items: z.array(assignmentSchema.extend({ expected: z.string().min(1).max(100_000) }).strict()).min(1).max(500),
}).strict();
export type AssignmentReviewInput = z.output<typeof assignmentReviewSchema>;


export const periodSchema = z
  .object({
    id: z.number().int().positive().optional(),
    label: requiredText(30, 'o nome do período'),
    start: time('início'),
    end: time('término'),
    kind: z.enum(['aula', 'intervalo']),
  })
  .superRefine((v, ctx) => {
    if (TIME_PATTERN.test(v.start) && TIME_PATTERN.test(v.end) && toMinutes(v.end) <= toMinutes(v.start)) {
      ctx.addIssue({ code: 'custom', path: ['end'], message: 'O término deve ser depois do início.' });
    }
  });

export const periodsReplaceSchema = z
  .object({ periods: z.array(periodSchema).max(20, { error: 'Limite de 20 períodos por turno.' }) })
  .superRefine((v, ctx) => {
    if (v.periods.filter((period) => period.kind === 'aula').length > 6) {
      ctx.addIssue({ code: 'custom', path: ['periods'], message: 'Cada turno pode ter até 6 tempos de aula.' });
    }
    const sorted = [...v.periods].map((p, i) => ({ ...p, i })).sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
    for (let k = 1; k < sorted.length; k++) {
      if (toMinutes(sorted[k].start) < toMinutes(sorted[k - 1].end)) {
        ctx.addIssue({
          code: 'custom',
          path: ['periods', sorted[k].i, 'start'],
          message: `Sobrepõe o período "${sorted[k - 1].label}" (${sorted[k - 1].start}–${sorted[k - 1].end}).`,
        });
      }
    }
  });
export type PeriodsReplaceInput = z.output<typeof periodsReplaceSchema>;

export const shiftParamSchema = z.enum(SHIFT_KEYS);

export const settingsSchema = z.object({
  excludedDates: z.array(z.iso.date()).max(3660)
    .transform((dates) => [...new Set(dates)].sort()).optional(),
  enabledDays: z
    .array(weekday)
    .min(1, { error: 'Habilite pelo menos um dia da semana.' })
    .transform((days) => [...new Set(days)].sort()),
  enabledShifts: z
    .array(z.enum(SHIFT_KEYS))
    .min(1, { error: 'Habilite pelo menos um turno.' })
    .transform((s) => SHIFT_KEYS.filter((k) => s.includes(k))),
  lessonDuration: z.coerce
    .number()
    .int()
    .min(20, { error: 'A duração mínima é de 20 minutos.' })
    .max(180, { error: 'A duração máxima é de 180 minutos.' }),
});
export type SettingsInput = z.output<typeof settingsSchema>;

export const importRequestSchema = z.object({
  rows: z
    .array(
      z.object({
        line: z.number().int().positive(),
        values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]).transform((v) => (v === null ? '' : String(v)))),
      }),
    )
    .min(1, { error: 'A planilha não tem linhas para importar.' })
    .max(MAX_IMPORT_ROWS, { error: `Importe no máximo ${MAX_IMPORT_ROWS.toLocaleString('pt-BR')} linhas por vez.` }),
  options: z
    .object({
      existing: z.enum(['update', 'skip']).default('update'),
      createMissingSubjects: z.boolean().default(false),
      replaceExisting: z.boolean().default(false),
      fixedTeacherId: z.number().int().positive().optional(),
      fixedClassId: z.number().int().positive().optional(),
    })
    .default({ existing: 'update', createMissingSubjects: false, replaceExisting: false }),
  dryRun: z.boolean().default(false),
});

export const loginSchema = z.object({
  email: z.string({ error: 'Informe o e-mail.' }).trim().min(1, { error: 'Informe o e-mail.' }).max(200),
  password: z.string({ error: 'Informe a senha.' }).min(1, { error: 'Informe a senha.' }).max(200),
  remember: z.boolean().default(false),
});


export const teacherPayrollSchema = z.object({
  defaultWeeklyMinutes: z.number().int().min(1).max(10080).optional(),
  defaultRegencySegment: z.enum(SEGMENT_KEYS).optional(),
  unitId: z.number().int().positive(),
  references: z.array(z.object({label: z.string().trim().max(120),kind:z.enum(['regular','technical']),weeklyLessons:z.number().int().min(0).max(100)})).max(30).transform(rows=>rows.filter(row=>row.label||row.weeklyLessons>0)).refine(rows=>rows.every(row=>row.label.length>0),'Preencha a disciplina/curso da carga de referência ou remova a linha.'),
  regencies: z.array(z.object({classId:z.number().int().positive(),segment:z.enum(SEGMENT_KEYS),enabled:z.boolean().optional(),weeklyMinutes:z.number().int().min(1).max(10080).optional(),weekdays:z.array(weekday).min(1).max(6).transform((days)=>[...new Set(days)].sort())})).max(10),
}).superRefine((input,ctx)=>{
  if(new Set(input.regencies.map((r)=>r.classId)).size!==input.regencies.length)ctx.addIssue({code:'custom',path:['regencies'],message:'A mesma turma não pode ter duas regências para este professor.'});
});
export type TeacherPayrollInput = z.output<typeof teacherPayrollSchema>;

export const payrollHoursBatchSchema = z.object({
  unitId: z.number().int().positive(),
  teacherIds: z.array(z.number().int().positive()).min(1).max(100).transform((ids) => [...new Set(ids)].sort((a,b) => a-b)),
  weeklyMinutes: z.number().int().min(1).max(10080),
});

export const resolvePayrollReferenceSchema=z.object({teacherId:z.number().int().positive()});
