import { WeekGrid } from '@/components/schedule/WeekGrid';
import { displayPeriods, ScheduleDisplay, useScheduleDisplay } from '@/components/schedule/ScheduleDisplay';
import { Fragment, useCallback, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { CalendarClock, CalendarRange, Coffee, FilterX, Plus, Printer, X } from 'lucide-react';
import { Page } from '@/components/layout/Page';
import { DataGate } from '@/components/layout/DataGate';
import { Alert, Button, ButtonLink, Card, Combobox, EmptyState, Menu, Segmented } from '@/components/ui';
import { LessonChip } from '@/components/schedule/LessonChip';
import { GridLegend } from '@/components/schedule/GridLegend';
import { EmptySlot } from '@/components/schedule/WeekGrid';
import { OutsideGrid } from '@/components/schedule/EntitySchedule';
import { useScheduleActions } from '@/components/schedule/ScheduleActions';
import { ImportButton } from '@/features/import/ImportDialog';
import { useScheduleData, type ScheduleData } from '@/api/hooks';
import { useIsAdmin, useUnits } from '@/api/units';
import { useScheduleIndex, type ScheduleIndex } from '@/hooks/useScheduleIndex';
import { useHotkey } from '@/hooks/useHotkey';
import { cn } from '@/lib/cn';
import { plural } from '@/lib/text';
import { SUBJECT_STYLE } from '@/lib/subjectColors';
import { lessonsInPeriod, lessonsOutsideGrid, periodsForShifts } from '@shared/grid';
import { SHIFT_LABEL, WEEKDAY_LABEL, WEEKDAY_SHORT, shiftsOfClass } from '@shared/labels';
import type { Lesson, Period, SchoolClass, ShiftKey, Weekday } from '@shared/types';
import { GUIDES } from '@/lib/guides';

export function ScheduleOverviewPage() {
  const schedule = useScheduleData();
  const index = useScheduleIndex(schedule.data);
  const actions = useScheduleActions();
  const newLesson = useCallback(() => actions.createLesson(), [actions]);
  useHotkey('n', newLesson, actions.ready);

  return (
    <Page
      title="Quadro de horários"
      guide={GUIDES.schedule}
      width="wide"
      breadcrumbs={[{ label: 'Início', to: '/' }, { label: 'Quadro de horários' }]}
      description="Visão consolidada da escola por dia e turno. Clique em um horário vazio para alocar uma aula ou em uma aula para ver detalhes."
      actions={
        <>
          <ButtonLink to="/horarios/carga-pedagogica">Carga pedagógica (PPP)</ButtonLink>
          <PrintMenu />
          <ImportButton kind="lessons" label="Importar aulas" />
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={newLesson} disabled={!actions.ready} title="Atalho: N">
            Nova aula
          </Button>
        </>
      }
    >
      <DataGate data={schedule.data} isLoading={schedule.isLoading} error={schedule.error} onRetry={schedule.refetch}>
        {(data) => <Overview data={data} index={index} />}
      </DataGate>
    </Page>
  );
}

function PrintMenu() {
  return (
    <Menu
      label="Imprimir"
      trigger={<><Printer className="size-4" />Imprimir</>}
      items={[
        { label: 'Imprimir todas as turmas', icon: <Printer />, onSelect: () => window.open('/imprimir/turma/todas', '_blank') },
        { label: 'Imprimir resumo de todos os professores', icon: <Printer />, onSelect: () => window.open('/imprimir/professor/todos', '_blank') },
        { label: 'Imprimir jornadas de todos os professores', icon: <Printer />, onSelect: () => window.open('/imprimir/professor/todos?parte=jornada', '_blank') },
      ]}
    />
  );
}

function todayOr(days: Weekday[]): Weekday {
  const d = new Date().getDay();
  return (days.includes(d as Weekday) ? d : days[0] ?? 1) as Weekday;
}

function Overview({ data, index }: { data: ScheduleData; index: ScheduleIndex }) {
  const { showTimes, showBreaks } = useScheduleDisplay();
  const actions = useScheduleActions();
  const [params, setParams] = useSearchParams();
  const isAdmin = useIsAdmin();
  const { data: units = [] } = useUnits();
  const selectedUnit = isAdmin ? units.find((u) => u.code === params.get('unidade')) : undefined;
  const unitCodes = new Map(isAdmin ? units.map((u) => [u.id, u.code]) : []);
  const classLabel = (c: SchoolClass) => {
    const code = c.unitId === undefined ? undefined : unitCodes.get(c.unitId);
    return code ? `${code} · ${c.name}` : c.name;
  };
  const days = data.settings.enabledDays;
  const shifts = data.settings.enabledShifts;

  // "dia=semana" mostra a semana inteira em uma tela só.
  const week = params.get('dia') === 'semana';
  const day = (() => {
    const v = Number(params.get('dia'));
    return (days.includes(v as Weekday) ? v : todayOr(days)) as Weekday;
  })();
  const shift = (() => {
    const v = params.get('turno') as ShiftKey | null;
    if (v && shifts.includes(v)) return v;
    const h = new Date().getHours();
    const guess: ShiftKey = h >= 18 ? 'noite' : h >= 12 ? 'tarde' : 'manha';
    return shifts.includes(guess) ? guess : shifts[0];
  })();
  const teacherId = Number(params.get('professor')) || null;
  const classId = Number(params.get('turma')) || null;
  const subjectId = Number(params.get('disciplina')) || null;

  const set = (key: string, value: string | number | null) =>
    setParams(
      (p) => {
        if (key === 'unidade') {
          p.delete('professor');
          p.delete('turma');
        }
        if (key === 'professor' && value) {
          const lessons = data.lessons
            .filter((lesson) => lesson.teacherId === Number(value)
              && (!selectedUnit || lesson.unitId === selectedUnit.id)
              && (!classId || lesson.classId === classId)
              && (!subjectId || lesson.subjectId === subjectId))
            .sort((a, b) => Number(b.weekday === day) - Number(a.weekday === day) || a.weekday - b.weekday || a.start.localeCompare(b.start));
          const lesson = lessons[0];
          if (lesson) {
            const schoolClass = data.classes.find((item) => item.id === lesson.classId);
            const period = data.periods.find((item) => item.kind === 'aula'
              && (!schoolClass || shiftsOfClass(schoolClass.shift).includes(item.shift))
              && item.start < lesson.end && lesson.start < item.end);
            if (period && shifts.includes(period.shift)) p.set('turno', period.shift);
            if (!week) p.set('dia', String(lesson.weekday));
          }
        }
        if (value === null || value === '') p.delete(key);
        else p.set(key, String(value));
        return p;
      },
      { replace: true },
    );
  const clearFilters = () =>
    setParams(
      (p) => {
        p.delete('professor');
        p.delete('turma');
        p.delete('disciplina');
        p.delete('unidade');
        return p;
      },
      { replace: true },
    );

  const lessonFilter = (l: Lesson) =>
    (!selectedUnit || l.unitId === selectedUnit.id) && (!teacherId || l.teacherId === teacherId) && (!classId || l.classId === classId) && (!subjectId || l.subjectId === subjectId);
  const narrowing = Boolean(teacherId || subjectId);
  const hasFilters = Boolean(teacherId || classId || subjectId || selectedUnit);

  const periods = displayPeriods(periodsForShifts(data.periods, [shift]), showBreaks);
  const lessonPeriods = periods.filter((p) => p.kind === 'aula');

  const dayLessons = useMemo(
    () => data.lessons.filter((l) => (week ? days.includes(l.weekday) : l.weekday === day) && lessonFilter(l)),
    [data.lessons, week, days, day, teacherId, classId, subjectId, selectedUnit],
  );
  const viewDays = week ? days : [day];

  const unitClasses = data.classes.filter((c) => !selectedUnit || c.unitId === selectedUnit.id);
  const rows: SchoolClass[] = unitClasses
    .filter((c) => shiftsOfClass(c.shift).includes(shift))
    .filter((c) => c.active || data.lessons.some((l) => l.classId === c.id && viewDays.includes(l.weekday)))
    .filter((c) => !classId || c.id === classId)
    .filter((c) => !narrowing || dayLessons.some((l) => l.classId === c.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { numeric: true }));

  const countByDay = new Map<Weekday, number>(days.map((d) => [d, data.lessons.filter((l) => l.weekday === d && lessonFilter(l)).length]));
  const countByShift = new Map<ShiftKey, number>(
    shifts.map((s) => [
      s,
      data.lessons.filter((l) => viewDays.includes(l.weekday) && lessonFilter(l) && periodsForShifts(data.periods, [s]).some((p) => p.kind === 'aula' && lessonsInPeriod([l], l.weekday, p).length)).length,
    ]),
  );

  let emptyCount = 0;
  if (!narrowing) {
    for (const d of viewDays)
      for (const c of rows.filter((r) => r.active)) for (const p of lessonPeriods) if (!lessonsInPeriod(dayLessons.filter((l) => l.classId === c.id), d, p).length) emptyCount++;
  }

  const visibleCount = dayLessons.filter((l) => rows.some((r) => r.id === l.classId)).length;
  const outside = lessonsOutsideGrid(data.lessons.filter(lessonFilter), data.periods, days);
  const conflictLessons = data.lessons.filter((l) => (!selectedUnit || l.unitId === selectedUnit.id) && index.conflictLessonIds.has(l.id));

  const teacherOptions = data.teachers
    .filter((t) => !selectedUnit || t.unitId === selectedUnit.id || t.unitIds?.includes(selectedUnit.id))
    .map((t) => ({ value: t.id, label: t.name, description: t.active ? t.area ?? undefined : 'Inativo' }));
  const classOptions = unitClasses.map((c) => ({ value: c.id, label: classLabel(c), description: `${c.grade} · ${SHIFT_LABEL[c.shift]}` }));
  const subjectOptions = data.subjects.map((s) => ({
    value: s.id,
    label: s.name,
    leading: <span className={cn('size-2.5 rounded-full', SUBJECT_STYLE[s.color].dot)} />,
  }));

  if (data.classes.length === 0 || data.teachers.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<CalendarClock />}
          title="Cadastre professores e turmas para montar o quadro"
          description="O quadro de horários é formado pelas aulas que ligam um professor a uma turma em um dia e horário."
          action={
            <>
              {data.teachers.length === 0 && (
                <ButtonLink variant="primary" to="/professores">
                  Cadastrar professores
                </ButtonLink>
              )}
              {data.classes.length === 0 && <ButtonLink to="/turmas">Cadastrar turmas</ButtonLink>}
            </>
          }
        />
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {conflictLessons.length > 0 && (
        <Alert
          tone="danger"
          title={`${conflictLessons.length} aula(s) em conflito na programação`}
          action={
            <Button size="sm" onClick={() => actions.openLesson(conflictLessons[0])}>
              Revisar
            </Button>
          }
        >
          Aulas marcadas em vermelho se sobrepõem a outra aula do mesmo professor ou da mesma turma.
        </Alert>
      )}

      <ScheduleDisplay allowConfigure={isAdmin} />
      {/* Barra de navegação e filtros */}
      <Card className="flex flex-col gap-4 p-4">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <Segmented
            label="Dia da semana"
            className="w-full xl:w-auto"
            fill
            value={week ? 0 : day}
            onChange={(v) => set('dia', v === 0 ? 'semana' : v)}
            options={[
              ...days.map((d) => ({ value: d as number, label: <><span className="sm:hidden">{WEEKDAY_SHORT[d]}</span><span className="hidden sm:inline">{WEEKDAY_LABEL[d].replace('-feira', '')}</span></>, count: countByDay.get(d) })),
              { value: 0, label: <span className="inline-flex items-center gap-1.5 font-bold"><CalendarRange className="size-4" />Semana inteira</span> },
            ]}
          />
          {shifts.length > 1 && (
            <Segmented label="Turno" value={shift} onChange={(v) => set('turno', v)} options={shifts.map((s) => ({ value: s, label: SHIFT_LABEL[s], count: countByShift.get(s) }))} />
          )}
        </div>
        {isAdmin && units.length > 0 && (
          <Segmented
            label="Unidade"
            value={selectedUnit?.code ?? ''}
            onChange={(code) => set('unidade', code)}
            options={[
              { value: '', label: 'Todas as unidades' },
              ...units.map((u) => ({ value: u.code, label: `${u.code} · ${u.name}` })),
            ]}
          />
        )}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_auto]">
          <FilterCombo label="Professor" options={teacherOptions} value={teacherId} onChange={(v) => set('professor', v)} placeholder="Todos os professores" />
          <FilterCombo label="Turma" options={classOptions} value={classId} onChange={(v) => set('turma', v)} placeholder="Todas as turmas" />
          <FilterCombo
            label="Disciplina"
            options={subjectOptions}
            value={subjectId}
            onChange={(v) => set('disciplina', v)}
            placeholder={data.subjects.length ? 'Todas as disciplinas' : 'Nenhuma disciplina cadastrada'}
            disabled={data.subjects.length === 0}
          />
          <div className="flex items-end">
            <Button variant="ghost" icon={<FilterX className="size-4" />} onClick={clearFilters} disabled={!hasFilters} className="w-full lg:w-auto">
              Limpar filtros
            </Button>
          </div>
        </div>
        {hasFilters && (
          <div className="flex flex-wrap items-center gap-2 text-[13px]" aria-label="Filtros aplicados">
            <span className="text-muted">Filtrando por:</span>
            {teacherId && <FilterChip label={`Professor: ${index.teacherById.get(teacherId)?.name ?? '—'}`} onRemove={() => set('professor', null)} />}
            {classId && <FilterChip label={`Turma: ${index.classById.get(classId)?.name ?? '—'}`} onRemove={() => set('turma', null)} />}
            {subjectId && <FilterChip label={`Disciplina: ${index.subjectById.get(subjectId)?.name ?? '—'}`} onRemove={() => set('disciplina', null)} />}
          </div>
        )}
      </Card>

      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-bold">
          {week ? 'Semana inteira' : WEEKDAY_LABEL[day]} · {SHIFT_LABEL[shift]}
        </h2>
        <p className="text-[13px] text-muted">
          <strong className="tabular font-semibold text-ink">{visibleCount}</strong> {visibleCount === 1 ? 'aula' : 'aulas'}
          {!narrowing && !week && (
            <>
              {' · '}
              <strong className="tabular font-semibold text-ink">{emptyCount}</strong> {emptyCount === 1 ? 'horário vago' : 'horários vagos'}
            </>
          )}
          {' · '}
          {plural(rows.length, 'turma', 'turmas')}
        </p>
      </div>

      {teacherId && (
        <p className="text-sm text-ink-2">
          Consultando {index.teacherById.get(teacherId)?.name} em {week ? 'toda a semana' : WEEKDAY_LABEL[day].toLowerCase()}, turno {SHIFT_LABEL[shift].toLowerCase()}.
          {' '}<Link to={`/horarios/professor/${teacherId}`} className="font-bold underline underline-offset-2">Ver a semana completa deste professor</Link>
        </p>
      )}
      {!week && lessonPeriods.length > 0 && rows.length > 0 && <GridLegend variant={week ? 'week' : 'day'} className="-mt-2" />}

      {lessonPeriods.length === 0 ? (
        <Card>
          <EmptyState
            icon={<CalendarClock />}
            title={`O turno ${SHIFT_LABEL[shift].toLowerCase()} não tem períodos de aula`}
            description="Configure os horários do turno para organizar as aulas."
            action={<ButtonLink to="/configuracoes">Configurar períodos</ButtonLink>}
          />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState
            compact
            title={hasFilters ? 'Nenhuma aula corresponde aos filtros' : `Nenhuma turma no turno ${SHIFT_LABEL[shift].toLowerCase()}`}
            description={hasFilters ? 'Troque o dia, o turno ou limpe os filtros.' : 'Turmas deste turno aparecerão aqui assim que forem cadastradas.'}
            action={
              hasFilters ? (
                <Button icon={<FilterX className="size-4" />} onClick={clearFilters}>
                  Limpar filtros
                </Button>
              ) : (
                <ButtonLink to="/turmas">Cadastrar turma</ButtonLink>
              )
            }
          />
        </Card>
      ) : (
        week ? (
          <WeekMatrix rows={rows} periods={periods} days={days} lessons={dayLessons} index={index} narrowing={narrowing} classLabel={classLabel} showTimes={showTimes} />
        ) : (
        <>
          <MatrixDesktop rows={rows} periods={periods} day={day} lessons={dayLessons} index={index} narrowing={narrowing} classLabel={classLabel} showTimes={showTimes} />
          <MatrixMobile rows={rows} periods={periods} day={day} lessons={dayLessons} index={index} narrowing={narrowing} classLabel={classLabel} showTimes={showTimes} />
        </>
        )
      )}

      {outside.length > 0 && <OutsideGrid lessons={outside} index={index} perspective="overview" onOpen={actions.openLesson} />}
    </div>
  );
}

interface MatrixProps {
  rows: SchoolClass[];
  periods: Period[];
  day: Weekday;
  lessons: Lesson[];
  index: ScheduleIndex;
  narrowing: boolean;
  showTimes: boolean;
  classLabel: (schoolClass: SchoolClass) => string;
}

function MatrixDesktop({ rows, periods, day, lessons, index, narrowing, classLabel, showTimes }: MatrixProps) {
  const actions = useScheduleActions();
  return (
    <div className="hidden overflow-x-auto rounded-xl bg-surface shadow-raise ring-1 ring-line-strong scrollbar-thin md:block">
      <table className="w-full border-separate border-spacing-0">
        <caption className="sr-only">
          Quadro de horários de {WEEKDAY_LABEL[day]}: turmas nas linhas e períodos nas colunas
        </caption>
        <thead>
          <tr>
            <th scope="col" className="sticky top-0 left-0 z-20 min-w-[132px] bg-nav px-4 py-3 text-left text-xs font-bold tracking-wide text-nav-text uppercase">
              Turma
            </th>
            {periods.map((p) =>
              p.kind === 'intervalo' ? (
                <th key={p.id} scope="col" className="w-9 border-l border-nav-line bg-nav-2 px-1 py-3" title={`${p.label} ${p.start}–${p.end}`}>
                  <Coffee className="mx-auto size-3.5 text-nav-text" aria-hidden="true" />
                  <span className="sr-only">{p.label}</span>{showTimes && <span className="block text-xs tabular">{p.start}–{p.end}</span>}
                </th>
              ) : (
                <th key={p.id} scope="col" title={`${p.start}–${p.end}`} className="min-w-[86px] border-l border-nav-line bg-nav px-2 py-2.5 text-left text-white">
                  <span className="block text-[14px] font-bold">{p.label}</span>{showTimes && <span className="block text-xs tabular">{p.start}–{p.end}</span>}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const classLessons = lessons.filter((l) => l.classId === c.id);
            return (
              <tr key={c.id}>
                <th scope="row" className="sticky left-0 z-10 border-b border-line-strong bg-subtle px-4 py-2 text-left align-middle">
                  <Link to={`/horarios/turma/${c.id}`} className="text-[15px] font-bold text-ink hover:underline underline-offset-2">
                    {classLabel(c)}
                  </Link>
                  <span className="block max-w-[150px] truncate text-xs font-semibold text-ink-2">{c.grade}</span>
                </th>
                {periods.map((p) =>
                  p.kind === 'intervalo' ? (
                    <td key={p.id} className="border-b border-l border-line-strong bg-canvas bg-[repeating-linear-gradient(135deg,transparent_0_6px,rgb(29_32_37/0.05)_6px_12px)]" />
                  ) : (
                    <td key={p.id} className="h-[70px] border-b border-l border-line-strong bg-subtle/70 p-1.5 align-top">
                      <Cell
                        lessons={lessonsInPeriod(classLessons, day, p)}
                        index={index}
                        period={p}
                        canCreate={c.active && !narrowing}
                        onCreate={() => actions.createLesson({ classId: c.id, weekday: day, start: p.start, end: p.end })}
                        label={`turma ${classLabel(c)}, ${p.label}`}
                      />
                    </td>
                  ),
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Semana inteira em uma tela: horários nas linhas, dias nas colunas e, em cada quadro, uma linha por turma. */
function WeekMatrix({ rows, periods, days, lessons, index, classLabel, showTimes }: Omit<MatrixProps, 'day'> & { days: Weekday[] }) {
  const actions = useScheduleActions();
  const [, setParams] = useSearchParams();
  const [chosenClass, setChosenClass] = useState<number | null>(null);
  const activeClass = rows.length === 1 ? rows[0] : rows.find((schoolClass) => schoolClass.id === chosenClass);
  const today = new Date().getDay();
  const rowIds = new Set(rows.map((schoolClass) => schoolClass.id));
  const scheduled = lessons.filter((lesson) => rowIds.has(lesson.classId)
    && periods.some((period) => period.kind === 'aula' && period.start < lesson.end && lesson.start < period.end));
  const withLessons = new Set(scheduled.map((lesson) => lesson.classId)).size;
  const shortClassName = (schoolClass: SchoolClass) =>
    classLabel(schoolClass).replace(/-?s*(d{4})s*-s*/g, '').replace(/Ensino Fundamental/gi, 'Fund.').replace(/Ensino Médio/gi, 'Médio');

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="min-w-0 flex-1 basis-56">
          <h3 className="font-bold">{activeClass ? classLabel(activeClass) : 'Agenda da semana'}</h3>
          <p className="mt-1 text-sm text-muted">
            {activeClass ? 'Clique em um tempo livre para cadastrar ou em uma aula para editar.' : `${scheduled.length} aulas em ${withLessons} turmas. Escolha uma turma para consultar os tempos livres e montar sua semana.`}
          </p>
        </div>
        <div className="w-full min-w-0 sm:w-80">
          <Combobox value={activeClass?.id ?? null} onChange={setChosenClass}
            clearable={rows.length > 1} placeholder="Visão geral de todas as turmas"
            options={rows.map((schoolClass) => ({ value: schoolClass.id, label: classLabel(schoolClass) }))} />
        </div>
      </Card>

      {activeClass ? (
        <WeekGrid periods={periods} days={days}
          lessons={scheduled.filter((lesson) => lesson.classId === activeClass.id)}
          index={index} perspective="class" showDisplayControls={false}
          caption={`Semana da turma ${classLabel(activeClass)}`}
          onOpen={actions.openLesson}
          onCreate={activeClass.active ? (weekday, period) => actions.createLesson({
            classId: activeClass.id, weekday, start: period.start, end: period.end,
          }) : undefined} />
      ) : (
        <div className="grid min-w-0 gap-3 md:grid-cols-2 xl:grid-cols-5">
          {days.map((day) => {
            const dayLessons = scheduled.filter((lesson) => lesson.weekday === day)
              .sort((a, b) => a.start.localeCompare(b.start) || classLabel(index.classById.get(a.classId)!).localeCompare(classLabel(index.classById.get(b.classId)!)));
            return (
              <section key={day} className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line-strong bg-surface shadow-raise">
                <header className={cn('flex items-center justify-between gap-2 px-3 py-3', day === today ? 'bg-brand text-ink' : 'bg-nav text-white')}>
                  <h3 className="font-bold text-sm">{WEEKDAY_LABEL[day].replace('-feira', '')}</h3>
                  <span className="rounded-full bg-white/15 px-2 py-0.5 text-xs font-semibold">{dayLessons.length} aulas</span>
                </header>
                <div className="scrollbar-thin flex max-h-[680px] min-h-40 flex-1 flex-col gap-3 overflow-y-auto p-3">
                  {periods.map((period) => {
                    if (period.kind === 'intervalo') {
                      return <div key={period.id} className="flex items-center gap-2 rounded-lg bg-subtle px-2 py-2 text-xs text-muted">
                        <Coffee className="size-3.5" />{period.label}
                        {showTimes && <span>{period.start}–{period.end}</span>}
                      </div>;
                    }
                    // Uma aula dupla é exibida uma vez, com os horários da própria aula.
                    const slots = dayLessons.filter((lesson) => lesson.start < period.end && period.start < lesson.end
                      && !periods.some((previous) => previous.kind === 'aula' && previous.start < period.start
                        && previous.start < lesson.end && lesson.start < previous.end));
                    if (slots.length === 0) return null;
                    return (
                      <div key={period.id} className="flex flex-col gap-2">
                        <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                          <span className="font-bold text-ink-2">{period.label}</span>
                          {showTimes && <span className="tabular text-muted">{period.start}–{period.end}</span>}
                        </div>
                        {slots.map((lesson) => {
                          const schoolClass = index.classById.get(lesson.classId)!;
                          const subject = lesson.subjectId ? index.subjectById.get(lesson.subjectId) : undefined;
                          const style = subject ? SUBJECT_STYLE[subject.color] : undefined;
                          const teacher = index.teacherById.get(lesson.teacherId ?? -1);
                          return (
                            <button key={lesson.id} type="button" onClick={() => actions.openLesson(lesson)}
                              title={`${classLabel(schoolClass)} · ${lesson.start}–${lesson.end}`}
                              className={cn('min-w-0 rounded-lg border-l-4 p-2.5 text-left ring-1 ring-inset transition-shadow hover:shadow-raise focus-visible:outline-2 focus-visible:outline-ink',
                                style ? `${style.chip} ${style.ring}` : 'border-line-strong bg-subtle ring-line',
                                index.conflictLessonIds.has(lesson.id) && 'ring-2 ring-danger')}>
                              <span className="block break-words text-xs font-bold leading-snug">{shortClassName(schoolClass)}</span>
                              <span className="mt-1 block break-words text-sm font-semibold leading-snug">{subject?.name ?? 'Sem disciplina'}</span>
                              <span className="mt-1 block break-words text-xs leading-snug opacity-80">{teacher?.name ?? 'Professor'}</span>
                              {showTimes && <span className="mt-1 block text-[11px] tabular opacity-75">{lesson.start}–{lesson.end}</span>}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                  {dayLessons.length === 0 && <p className="py-6 text-center text-sm text-muted">Sem aulas neste turno.</p>}
                </div>
                <button type="button" className="border-t border-line bg-subtle px-3 py-3 text-sm font-semibold text-ink-2 hover:bg-brand-soft"
                  onClick={() => setParams((params) => { params.set('dia', String(day)); return params; }, { replace: true })}>
                  Abrir este dia
                </button>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function MatrixMobile({ rows, periods, day, lessons, index, narrowing, classLabel, showTimes }: MatrixProps) {
  const actions = useScheduleActions();
  return (
    <div className="flex flex-col gap-3 md:hidden">
      {rows.map((c) => {
        const classLessons = lessons.filter((l) => l.classId === c.id);
        return (
          <Card key={c.id} className="overflow-hidden">
            <div className="flex items-baseline justify-between border-b border-line px-4 py-2.5">
              <Link to={`/horarios/turma/${c.id}`} className="font-bold">
                Turma {classLabel(c)}
              </Link>
              <span className="text-xs text-muted">{c.grade}</span>
            </div>
            <ul>
              {periods.map((p) => {
                if (p.kind === 'intervalo') {
                  return narrowing ? null : (
                    <li key={p.id} title={`${p.label} ${p.start}–${p.end}`} className="border-b border-line bg-canvas px-4 py-2 text-muted">
                      <Coffee className="size-3.5" aria-hidden="true" />
                      <span className="sr-only">{p.label}</span>{showTimes && <span className="block text-xs tabular">{p.start}–{p.end}</span>}
                    </li>
                  );
                }
                const ls = lessonsInPeriod(classLessons, day, p);
                if (narrowing && ls.length === 0) return null;
                return (
                  <li key={p.id} className="flex gap-3 border-b border-line px-4 py-2 last:border-b-0">
                    <span title={`${p.start}–${p.end}`} className="w-16 shrink-0 pt-1.5">
                      <span className="block text-xs font-bold">{p.label}</span>{showTimes && <span className="block text-xs tabular">{p.start}–{p.end}</span>}
                    </span>
                    <div className="min-w-0 flex-1">
                      <Cell
                        lessons={ls}
                        index={index}
                        period={p}
                        canCreate={c.active && !narrowing}
                        alwaysVisible
                        onCreate={() => actions.createLesson({ classId: c.id, weekday: day, start: p.start, end: p.end })}
                        label={`turma ${classLabel(c)}, ${p.label}`}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          </Card>
        );
      })}
    </div>
  );
}

function Cell({
  lessons,
  index,
  period,
  canCreate,
  onCreate,
  label,
  alwaysVisible,
}: {
  lessons: Lesson[];
  index: ScheduleIndex;
  period: Period;
  canCreate: boolean;
  onCreate: () => void;
  label: string;
  alwaysVisible?: boolean;
}) {
  const actions = useScheduleActions();
  if (lessons.length === 0) {
    return canCreate ? <EmptySlot label={`Adicionar aula: ${label}`} onClick={onCreate} alwaysVisible={alwaysVisible} /> : null;
  }
  return (
    <div className="flex flex-col gap-1">
      {lessons.map((l) => (
        <Fragment key={l.id}>
          <LessonChip lesson={l} index={index} perspective="class" period={period} onClick={actions.openLesson} compact />
        </Fragment>
      ))}
    </div>
  );
}

function FilterCombo({
  label,
  ...props
}: {
  label: string;
  options: { value: number; label: string; description?: string; leading?: React.ReactNode }[];
  value: number | null;
  onChange: (v: number | null) => void;
  placeholder: string;
  disabled?: boolean;
}) {
  const id = `filtro-${label.toLowerCase()}`;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-semibold text-muted">
        {label}
      </label>
      <Combobox id={id} clearable {...props} />
    </div>
  );
}

function FilterChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span className="inline-flex h-7 items-center gap-1 rounded-pill bg-brand-soft pr-1 pl-3 font-semibold text-brand-ink">
      {label}
      <button type="button" onClick={onRemove} aria-label={`Remover filtro ${label}`} className="grid size-5 place-items-center rounded-full hover:bg-brand/40">
        <X className="size-3" />
      </button>
    </span>
  );
}

