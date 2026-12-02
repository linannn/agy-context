import { useMemo, useState } from 'react';
import type { InsightsPreset, InsightsSnapshot, InsightsTallyRow } from '../../shared/types.ts';
import { nameColor, partsOf, pressureColorOf, RING_COLOR, TIMING_COLOR } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct, fmtRelativeTime } from '../../shared/format.ts';
import { openHostConversation } from '../api.ts';
import { catLabelOf, makeT, ringLabelOf, type Locale } from '../i18n.ts';
import { Card, Donut, IconClock, IconPie, IconRefresh, SearchBox, SliceList } from './Primitives.tsx';

const PAGE_SIZE = 12;

export function InsightsView(props: {
  data: InsightsSnapshot | null;
  loading: boolean;
  preset: InsightsPreset;
  onPresetChange: (p: InsightsPreset) => void;
  onRefresh: () => void;
  locale: Locale;
  onInspectSession: (convId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { data, loading, preset, onPresetChange, onRefresh, locale, onInspectSession, onToast } = props;
  const t = useMemo(() => makeT(locale), [locale]);

  const [heatMetric, setHeatMetric] = useState<'sessions' | 'tokens'>('tokens');
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [selectedPick, setSelectedPick] = useState<{ kind: 'skill' | 'tool' | 'cmd'; name: string } | null>(null);
  const [search, setSearch] = useState('');
  const [coverage, setCoverage] = useState<'all' | 'active' | 'archived'>('all');
  const [sort, setSort] = useState<'recent' | 'tokens' | 'context'>('recent');
  const [page, setPage] = useState(1);
  const [tokenHover, setTokenHover] = useState<string | null>(null);
  const [timeHover, setTimeHover] = useState<string | null>(null);

  const filteredSessions = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    const list = data.sessions.filter((s) => {
      if (coverage === 'active' && s.archived) return false;
      if (coverage === 'archived' && !s.archived) return false;
      if (selectedDay && !s.days.includes(selectedDay)) return false;
      if (selectedProject && s.project !== selectedProject) return false;
      if (selectedPick) {
        if (selectedPick.kind === 'skill' && !s.skillNames.includes(selectedPick.name)) return false;
        if (selectedPick.kind === 'tool' && !s.toolNames.includes(selectedPick.name)) return false;
        if (selectedPick.kind === 'cmd' && !s.cmdNames.includes(selectedPick.name)) return false;
      }
      if (q && !s.title.toLowerCase().includes(q) && !s.lastUser.toLowerCase().includes(q) && !s.id.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });

    if (sort === 'tokens') return [...list].sort((a, b) => b.billedTokens - a.billedTokens);
    if (sort === 'context') return [...list].sort((a, b) => b.currentPromptTokens - a.currentPromptTokens);
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [data, search, coverage, selectedDay, selectedProject, selectedPick, sort]);

  const totalPages = Math.max(1, Math.ceil(filteredSessions.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageSessions = filteredSessions.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  // Organize 56 days into 8 columns x 7 rows
  const heatCols = useMemo(() => {
    if (!data) return [];
    const cols: Array<{ monthLabel: string; days: typeof data.heatmap56 }> = [];
    for (let w = 0; w < 8; w++) {
      const slice = data.heatmap56.slice(w * 7, w * 7 + 7);
      const first = slice[0]?.day || '';
      const prevFirst = w > 0 ? data.heatmap56[(w - 1) * 7]?.day || '' : '';
      const mon = first.slice(5, 7);
      const prevMon = prevFirst.slice(5, 7);
      cols.push({
        monthLabel: w === 0 || mon !== prevMon ? first.slice(5, 10) : '',
        days: slice,
      });
    }
    return cols;
  }, [data]);

  const maxHeat = useMemo(() => {
    if (!data) return 1;
    return Math.max(
      1,
      ...data.heatmap56.map((d) => (heatMetric === 'tokens' ? d.billedTokens : d.sessions)),
    );
  }, [data, heatMetric]);

  const heatLevel = (val: number): number => {
    if (val <= 0) return 0;
    const ratio = val / maxHeat;
    if (ratio >= 0.75) return 4;
    if (ratio >= 0.45) return 3;
    if (ratio >= 0.2) return 2;
    return 1;
  };

  if (loading && !data) {
    return (
      <div className="lc-ov">
        <div className="lc-ov-kpis">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="lc-ov-kpi" style={{ height: 68 }}>
              <div className="lc-skel" style={{ width: '50%', height: 10 }} />
              <div className="lc-skel" style={{ width: '40%', height: 18, marginTop: 6 }} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (!data) return <div className="lc-empty">No insights data available</div>;

  const k = data.kpis;
  const maxDailyTok = Math.max(1000, ...data.daily7.map((d) => d.billedTokens));
  const maxDailyTurns = Math.max(1, ...data.daily7.map((d) => d.turns));

  const tokenTotal = data.tokenBreakdown.reduce((a, b) => a + b.value, 0);
  const timingSlices = [
    { key: 'llm', label: t('timing.llm'), color: TIMING_COLOR.llm, value: data.timing.llmMs },
    { key: 'tools', label: t('timing.tools'), color: TIMING_COLOR.tools, value: data.timing.toolBusyMs },
    { key: 'other', label: t('timing.other'), color: TIMING_COLOR.other, value: data.timing.overheadMs },
  ];

  return (
    <div className="lc-ov">
      {/* Header */}
      <div className="lc-ov-head">
        <h2 className="lc-ov-title">{t('insights.title')}</h2>
        <span className="lc-ov-pill">
          {data.backfill.running ? 'Indexing…' : 'Indexed'} {data.backfill.indexed}/{data.backfill.total}
        </span>
        <button type="button" className="lc-icon-btn" onClick={onRefresh} title={t('nav.refresh')}>
          <IconRefresh />
        </button>

        <div className="lc-ov-ctl">
          <span className="lc-ov-pill">
            {data.range.from === '2000-01-01' ? 'All time' : `${data.range.from} → ${data.range.to}`}
          </span>
          <div className="lc-gran lc-gran-inline">
            {(['today', '7d', '30d', 'all'] as const).map((p) => (
              <button
                key={p}
                type="button"
                className={`lc-gran-btn ${preset === p ? 'lc-gran-on' : ''}`}
                onClick={() => {
                  setSelectedDay(null);
                  setPage(1);
                  onPresetChange(p);
                }}
              >
                {t(`insights.${p}` as Parameters<typeof t>[0])}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Band 1: 6 KPIs | 7-Day Usage | 8-Week Heatmap */}
      <div className="lc-ov-first">
        <div className="lc-ov-kpis">
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.sessions')}</span>
            <span className="lc-ov-kpi-val">{fmtNum(k.sessions)}</span>
            <span className="lc-ov-kpi-sub">
              {k.activeSessions} act · {k.archivedSessions} arc
            </span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.billed')}</span>
            <span className="lc-ov-kpi-val">{fmtCompact(k.billedTokens)}</span>
            <span className="lc-ov-kpi-sub">{fmtNum(k.totalTurns)} turns</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.cacheHit')}</span>
            <span className="lc-ov-kpi-val" style={{ color: 'var(--lc-success)' }}>
              {fmtPct(k.cacheHitRate * 100)}
            </span>
            <span className="lc-ov-kpi-sub">{fmtNum(k.llmCalls)} reqs</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.toolCalls')}</span>
            <span className="lc-ov-kpi-val">{fmtCompact(k.toolCalls)}</span>
            <span className="lc-ov-kpi-sub">{fmtDuration(k.toolBusyMs)}</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.activeTime')}</span>
            <span className="lc-ov-kpi-val">{fmtDuration(k.activeMs)}</span>
            <span className="lc-ov-kpi-sub">{data.timing.tps > 0 ? `${data.timing.tps} tok/s` : '—'}</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.compactions')}</span>
            <span className="lc-ov-kpi-val">{fmtNum(k.compactions)}</span>
            <span className="lc-ov-kpi-sub">checkpoints</span>
          </div>
        </div>

        {/* 7-Day Usage Chart */}
        <Card title={t('insights.usage7')}>
          <div className="lc-u7-plot">
            <div className="lc-u7-rail">
              <span style={{ top: '12%' }}>{fmtCompact(maxDailyTok)}</span>
              <span style={{ top: '55%' }}>{fmtCompact(maxDailyTok / 2)}</span>
              <span style={{ top: '98%' }}>0</span>
            </div>
            <div className="lc-u7-grid">
              {data.daily7.map((d) => {
                const tokH = Math.max(2, Math.round((d.billedTokens / maxDailyTok) * 96));
                const turnH = Math.max(2, Math.round((d.turns / maxDailyTurns) * 96));
                return (
                  <div
                    key={d.day}
                    className="lc-u7-col"
                    title={`${d.day}: ${fmtNum(d.billedTokens)} tok · ${d.turns} turns · ${d.sessions} sessions`}
                    onClick={() => {
                      setSelectedDay(selectedDay === d.day ? null : d.day);
                      setPage(1);
                    }}
                    style={{ cursor: 'pointer' }}
                  >
                    <div className="lc-u7-bar lc-u7-bar-tok" style={{ height: tokH }}>
                      {d.billedTokens > 0 ? <span className="lc-u7-val">{fmtCompact(d.billedTokens)}</span> : null}
                    </div>
                    <div className="lc-u7-bar lc-u7-bar-turns" style={{ height: turnH }} />
                  </div>
                );
              })}
            </div>
            <div className="lc-u7-days">
              {data.daily7.map((d) => (
                <span key={d.day} className="lc-u7-day">
                  {d.day.slice(5)}
                </span>
              ))}
            </div>
          </div>
        </Card>

        {/* 8-Week Activity Heatmap */}
        <Card
          title={t('insights.heatmap')}
          right={
            <div className="lc-gran">
              <button
                type="button"
                className={`lc-gran-btn ${heatMetric === 'tokens' ? 'lc-gran-on' : ''}`}
                onClick={() => setHeatMetric('tokens')}
              >
                Tokens
              </button>
              <button
                type="button"
                className={`lc-gran-btn ${heatMetric === 'sessions' ? 'lc-gran-on' : ''}`}
                onClick={() => setHeatMetric('sessions')}
              >
                Sessions
              </button>
            </div>
          }
        >
          <div className="lc-heat">
            <div className="lc-heat-cols">
              {heatCols.map((col, wIdx) => (
                <div key={wIdx} className="lc-heat-col">
                  {col.monthLabel ? <span className="lc-heat-mon">{col.monthLabel}</span> : null}
                  {col.days.map((d) => {
                    const v = heatMetric === 'tokens' ? d.billedTokens : d.sessions;
                    const lv = heatLevel(v);
                    const on = selectedDay === d.day;
                    return (
                      <button
                        key={d.day}
                        type="button"
                        className={`lc-heat-cell lc-heat-${lv} ${on ? 'lc-heat-on' : ''}`}
                        title={`${d.day}: ${fmtNum(d.billedTokens)} tok · ${d.sessions} sessions · ${d.turns} turns`}
                        onClick={() => {
                          setSelectedDay(on ? null : d.day);
                          setPage(1);
                        }}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
          <div className="lc-heat-legend">
            <span>Less</span>
            {[0, 1, 2, 3, 4].map((lv) => (
              <i key={lv} className={`lc-heat-${lv}`} />
            ))}
            <span>More</span>
          </div>
        </Card>
      </div>

      {/* Band 2: Aggregated Token Stats & Timing Stats */}
      <div className="lc-ov-stats">
        <Card title={t('tokens.title')} icon={<IconPie />}>
          <div className="lc-donut-row">
            <Donut
              slices={data.tokenBreakdown.map((b) => ({
                key: b.key,
                color: RING_COLOR[b.key],
                value: b.value,
                label: ringLabelOf(locale, b.key),
              }))}
              size={92}
              centerBold={fmtCompact(tokenTotal)}
              centerSub={t('tokens.billed')}
              hoverKey={tokenHover}
              onHoverKey={setTokenHover}
            />
            <SliceList
              items={data.tokenBreakdown.map((b) => ({
                key: b.key,
                label: ringLabelOf(locale, b.key),
                color: RING_COLOR[b.key],
                value: b.value,
                formatted: `${fmtCompact(b.value)} tok`,
              }))}
              total={tokenTotal}
              hoverKey={tokenHover}
              onHoverKey={setTokenHover}
            />
          </div>
        </Card>

        <Card title={t('time.title')} icon={<IconClock />}>
          <div className="lc-donut-row">
            <Donut
              slices={timingSlices}
              size={92}
              centerBold={fmtDuration(data.timing.activeMs)}
              centerSub={t('time.active')}
              hoverKey={timeHover}
              onHoverKey={setTimeHover}
            />
            <SliceList
              items={timingSlices.map((s) => ({ ...s, formatted: fmtDuration(s.value) }))}
              total={data.timing.activeMs}
              hoverKey={timeHover}
              onHoverKey={setTimeHover}
            />
          </div>
        </Card>
      </div>

      {/* Band 3: 4 Equal-Height Tally Tiles */}
      <div className="lc-ov-tiles">
        <TallyTile
          title={t('insights.projects')}
          rows={data.projects}
          selected={selectedProject}
          onPick={(name) => {
            setSelectedProject(selectedProject === name ? null : name);
            setPage(1);
          }}
          formatRight={(r) => `${fmtCompact(r.tokens || 0)} · ${r.sessions}s`}
        />
        <TallyTile
          title={t('insights.skills')}
          rows={data.skills}
          selected={selectedPick?.kind === 'skill' ? selectedPick.name : null}
          onPick={(name) => {
            setSelectedPick(selectedPick?.kind === 'skill' && selectedPick.name === name ? null : { kind: 'skill', name });
            setPage(1);
          }}
          formatRight={(r) => `×${r.count}`}
        />
        <TallyTile
          title={t('insights.tools')}
          rows={data.tools}
          selected={selectedPick?.kind === 'tool' ? selectedPick.name : null}
          onPick={(name) => {
            setSelectedPick(selectedPick?.kind === 'tool' && selectedPick.name === name ? null : { kind: 'tool', name });
            setPage(1);
          }}
          formatRight={(r) => `×${r.count}`}
        />
        <TallyTile
          title={t('insights.commands')}
          rows={data.commands}
          selected={selectedPick?.kind === 'cmd' ? selectedPick.name : null}
          onPick={(name) => {
            setSelectedPick(selectedPick?.kind === 'cmd' && selectedPick.name === name ? null : { kind: 'cmd', name });
            setPage(1);
          }}
          formatRight={(r) => `×${r.count}`}
        />
      </div>

      {/* Band 4: Searchable & Paginated Session Card Grid */}
      <Card>
        <div className="lc-ov-list-head">
          <b style={{ fontSize: 13 }}>{t('insights.sessionList')}</b>
          <span className="lc-ov-pill">{filteredSessions.length}</span>
          {selectedDay ? (
            <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedDay(null)}>
              {selectedDay} ×
            </button>
          ) : null}
          {selectedPick ? (
            <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedPick(null)}>
              {selectedPick.kind}: {selectedPick.name} ×
            </button>
          ) : null}
          <SearchBox
            value={search}
            onChange={(v) => {
              setSearch(v);
              setPage(1);
            }}
            placeholder={t('insights.searchPlaceholder')}
          />
          <select
            className="lc-br-pick"
            value={coverage}
            onChange={(e) => {
              setCoverage(e.target.value as 'all' | 'active' | 'archived');
              setPage(1);
            }}
          >
            <option value="all">{t('insights.allSessions')}</option>
            <option value="active">{t('insights.activeOnly')}</option>
            <option value="archived">{t('insights.archivedOnly')}</option>
          </select>
          <div className="lc-gran lc-gran-inline">
            {([
              ['recent', t('insights.sortRecent')],
              ['tokens', t('insights.sortTokens')],
              ['context', t('insights.sortContext')],
            ] as const).map(([kSort, lbl]) => (
              <button
                key={kSort}
                type="button"
                className={`lc-gran-btn ${sort === kSort ? 'lc-gran-on' : ''}`}
                onClick={() => setSort(kSort)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {/* Project Filter Chips */}
        {data.projects.length > 1 ? (
          <div className="lc-ov-groups">
            <button
              type="button"
              className={`lc-ov-chip ${selectedProject === null ? 'lc-ov-chip-on' : ''}`}
              onClick={() => {
                setSelectedProject(null);
                setPage(1);
              }}
            >
              All <span>{data.sessions.length}</span>
            </button>
            {data.projects.slice(0, 10).map((p) => (
              <button
                key={p.name}
                type="button"
                className={`lc-ov-chip ${selectedProject === p.name ? 'lc-ov-chip-on' : ''}`}
                onClick={() => {
                  setSelectedProject(selectedProject === p.name ? null : p.name);
                  setPage(1);
                }}
              >
                {p.name} <span>{p.sessions}</span>
              </button>
            ))}
          </div>
        ) : null}

        {pageSessions.length === 0 ? (
          <div className="lc-empty">—</div>
        ) : (
          <div className="lc-ov-grid">
            {pageSessions.map((s) => (
              <div
                key={s.id}
                className={`lc-ov-session ${s.isCurrent ? 'lc-ov-session-cur' : ''}`}
                onClick={() => onInspectSession(s.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') onInspectSession(s.id);
                }}
              >
                <div className="lc-ov-session-head">
                  {s.running ? <span className="lc-live-dot" style={{ marginTop: 5 }} /> : null}
                  <span className="lc-ov-session-title">{s.title}</span>
                  {s.isCurrent ? <span className="lc-br-tag" style={{ color: 'var(--color-blue-500)' }}>Current</span> : null}
                  {s.archived ? <span className="lc-br-tag">Archived</span> : null}
                </div>

                <div className="lc-ov-session-body">
                  <Donut
                    slices={partsOf(s.breakdown).map((p) => ({
                      key: p.key,
                      color: p.color,
                      value: p.value,
                      label: catLabelOf(locale, p.key as Parameters<typeof catLabelOf>[1]),
                    }))}
                    size={62}
                    centerBold={fmtCompact(s.currentPromptTokens)}
                    centerSub={fmtPct(s.occupancyPct, 0)}
                  />
                  <div className="lc-ov-session-meta">
                    <div>
                      <b style={{ color: 'var(--lc-fg)' }}>{s.shortModel}</b> · {fmtRelativeTime(s.updatedAt, locale)}
                    </div>
                    <div>
                      {s.turns} turns · {s.steps} steps · Hit {fmtPct(s.cacheHitRate * 100)}
                    </div>
                    <div>
                      Billed <b style={{ color: 'var(--lc-fg)' }}>{fmtCompact(s.billedTokens)}</b> ·{' '}
                      <span style={{ color: pressureColorOf(s.occupancyPct) }}>{fmtPct(s.occupancyPct)}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                      <span className="lc-br-tag mono">{s.project}</span>
                      <button
                        type="button"
                        className="lc-pill-btn"
                        style={{ padding: '0 6px', fontSize: 10 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (!openHostConversation(s.id)) {
                            onToast('Open chat works inside Antigravity desktop');
                          }
                        }}
                      >
                        {t('fleet.openConv')}
                      </button>
                    </div>
                  </div>
                </div>

                {s.lastUser ? <div className="lc-ov-session-last">{s.lastUser}</div> : null}
              </div>
            ))}
          </div>
        )}

        {totalPages > 1 ? (
          <div className="lc-ov-pager">
            <button
              type="button"
              className="lc-gran-btn"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              ‹ Prev
            </button>
            <span>
              Page {safePage} / {totalPages}
            </span>
            <button
              type="button"
              className="lc-gran-btn"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Next ›
            </button>
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function TallyTile(props: {
  title: string;
  rows: readonly InsightsTallyRow[];
  selected: string | null;
  onPick: (name: string) => void;
  formatRight: (r: InsightsTallyRow) => string;
}) {
  const maxVal = Math.max(1, props.rows[0]?.count || 1);
  return (
    <Card className="lc-ov-tile" title={props.title} right={<span className="lc-card-sub">{props.rows.length}</span>}>
      <div className="lc-ov-tile-body">
        {props.rows.length === 0 ? (
          <div className="lc-empty">—</div>
        ) : (
          props.rows.map((r) => {
            const col = nameColor(r.name);
            const on = props.selected === r.name;
            return (
              <button
                key={r.name}
                type="button"
                className={`lc-ov-tally ${on ? 'lc-ov-tally-on' : ''}`}
                title={r.description ? `${r.name}\n${r.description}` : r.name}
                onClick={() => props.onPick(r.name)}
              >
                <span className="lc-ov-tally-dot" style={{ background: col }} />
                <span className="lc-ov-tally-name">{r.name}</span>
                <span className="lc-ov-tally-n">{props.formatRight(r)}</span>
                <span
                  className="lc-ov-tally-bar"
                  style={{ width: `${Math.max(8, (r.count / maxVal) * 88)}%`, background: col }}
                />
              </button>
            );
          })
        )}
      </div>
    </Card>
  );
}
