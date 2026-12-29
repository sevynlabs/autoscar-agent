'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import {
  Users, MessagesSquare, Link2, Copy, Check, Plus, RefreshCw, Send, Save, Loader2,
  CalendarClock, Bot, Car, BarChart3, Newspaper, Sparkles, Trash2, Power, ExternalLink, Database,
} from 'lucide-react';

type PostType = 'new_offers' | 'deals' | 'variety' | 'content' | 'blog' | 'poll';

interface ScheduleItem { time: string; type: PostType; days?: number[] }

interface Config {
  enabled: boolean;
  instanceName: string | null;
  namePrefix: string;
  capacity: number;
  adminsOnly: boolean;
  description: string;
  photoUrl: string | null;
  adminPhones: string[];
  ctaPhone: string;
  carsPerPost: number;
  schedule: ScheduleItem[];
  pollDay: number;
  pollTime: string;
  catalogSyncTime: string;
  aiModel: string;
  aiPrompt: string;
}

interface Group {
  id: string;
  number: number;
  name: string;
  jid: string;
  inviteLink: string | null;
  memberCount: number;
  status: 'active' | 'full' | 'archived';
  lastCheckedAt: string | null;
  createdAt: string;
}

interface Post {
  id: string;
  type: string;
  status: string;
  title: string | null;
  body: string | null;
  imageUrl: string | null;
  payload: PostPayload | null;
  error: string | null;
  createdAt: string;
}

interface PostPayload {
  sends?: { number: number; ok: number; failed: number; error?: string }[];
  ads?: { id: number; title: string; price: number; url: string }[];
  options?: string[];
}

interface Overview {
  config: Config;
  groups: Group[];
  totals: { groups: number; members: number; postsLast7d: number };
  catalog: { active: number; newLast24h: number; priceDropsLast3d: number; lastSyncAt: string | null };
  joinPath: string;
}

interface Instance { instanceName?: string; name?: string; status?: string; provider?: string }

const TYPE_LABEL: Record<string, string> = {
  new_offers: 'Ofertas novas',
  variety: 'Ofertas variadas',
  deals: 'Mais baratos / baixou o preço',
  content: 'Conteúdo do dia (lançamento, curiosidade, blog, dica)',
  blog: 'Artigo do blog',
  poll: 'Enquete da semana',
  poll_offers: 'Mais votados da enquete',
  command: 'Comando ao agente',
  manual: 'Mensagem manual',
  catalog_sync: 'Sincronização do catálogo',
};

const TYPE_ICON: Record<string, typeof Car> = {
  new_offers: Car, deals: Car, variety: Car, content: Sparkles, blog: Newspaper, poll: BarChart3, poll_offers: Car, command: Bot, manual: Send, catalog_sync: Database,
};

const STATUS_STYLE: Record<string, string> = {
  sent: 'bg-green-50 text-green-700 dark:bg-green-500/10 dark:text-green-400',
  partial: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400',
  failed: 'bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-400',
  skipped: 'bg-neutral-100 text-neutral-600 dark:bg-white/5 dark:text-neutral-400',
  running: 'bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-400',
};
const STATUS_LABEL: Record<string, string> = {
  sent: 'Enviado', partial: 'Parcial', failed: 'Falhou', skipped: 'Sem material', running: 'Enviando',
};

const GROUP_STATUS: Record<Group['status'], { label: string; cls: string }> = {
  active: { label: 'Recebendo membros', cls: 'bg-green-50 text-green-700 dark:bg-green-500/10 dark:text-green-400' },
  full: { label: 'Cheio', cls: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400' },
  archived: { label: 'Arquivado', cls: 'bg-neutral-100 text-neutral-600 dark:bg-white/5 dark:text-neutral-400' },
};

const WEEKDAYS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

const card = 'bg-white dark:bg-[#141414] rounded-xl border border-neutral-200 dark:border-white/[0.06] shadow-sm';
const inputCls = 'w-full h-9 px-3 rounded-md text-sm bg-neutral-50 dark:bg-white/5 border border-neutral-200 dark:border-white/10 text-neutral-900 dark:text-white outline-none focus:border-red-500';
const labelCls = 'block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1';
const btn = 'inline-flex items-center gap-2 h-9 px-3 rounded-lg text-sm font-medium border border-neutral-200 dark:border-white/10 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/5 disabled:opacity-40 disabled:cursor-not-allowed transition-colors';
const btnPrimary = 'inline-flex items-center gap-2 h-9 px-3 rounded-lg text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors';

function fmtDate(s: string | null) {
  if (!s) return '—';
  return new Date(s).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => { navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}
      className={btn}
      aria-label="Copiar link"
    >
      {done ? <Check className="h-4 w-4 text-green-600" /> : <Copy className="h-4 w-4" />} {done ? 'Copiado' : 'Copiar'}
    </button>
  );
}

export default function GruposPage() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<'grupos' | 'comando' | 'agenda' | 'config' | 'historico'>('grupos');
  const [flash, setFlash] = useState<{ ok: boolean; text: string } | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['community-overview'],
    queryFn: () => api.get<Overview>('/community/overview'),
    refetchInterval: 30_000,
  });
  const { data: posts } = useQuery({
    queryKey: ['community-posts'],
    queryFn: () => api.get<Post[]>('/community/posts?limit=100'),
    refetchInterval: 20_000,
  });

  // Rascunho local da configuração; até o primeiro ajuste, usa a do servidor.
  const [draft, setForm] = useState<Config | null>(null);
  const form = draft ?? data?.config ?? null;

  const notify = (ok: boolean, text: string) => { setFlash({ ok, text }); setTimeout(() => setFlash(null), 6000); };
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['community-overview'] });
    qc.invalidateQueries({ queryKey: ['community-posts'] });
  };

  const action = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown; msg: string }) => api.post(path, body ?? {}),
    onSuccess: (_d, v) => { notify(true, v.msg); setTimeout(refresh, 3000); },
    onError: (e: Error) => notify(false, e.message),
  });

  const save = useMutation({
    mutationFn: (cfg: Partial<Config>) => api.patch<Config>('/community/config', cfg),
    onSuccess: (cfg) => { setForm(cfg); notify(true, 'Configuração salva.'); refresh(); },
    onError: (e: Error) => notify(false, e.message),
  });

  const patchGroup = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Partial<Group> }) => api.patch(`/community/groups/${id}`, body),
    onSuccess: () => { notify(true, 'Grupo atualizado.'); refresh(); },
    onError: (e: Error) => notify(false, e.message),
  });

  const joinUrl = typeof window !== 'undefined' && data ? `${window.location.origin}/api${data.joinPath}` : '';
  const active = data?.groups.find((g) => g.status === 'active');

  if (isLoading || !form || !data) {
    return (
      <div className="p-6 flex items-center gap-2 text-sm text-neutral-500">
        {error ? <span className="text-red-600">Erro ao carregar: {(error as Error).message}</span> : <><Loader2 className="h-4 w-4 animate-spin" /> Carregando grupos…</>}
      </div>
    );
  }

  const set = <K extends keyof Config>(k: K, v: Config[K]) => setForm({ ...form, [k]: v });

  const kpis = [
    { label: 'Grupos', value: data.totals.groups, icon: MessagesSquare },
    { label: 'Membros', value: data.totals.members, icon: Users },
    { label: 'Posts em 7 dias', value: data.totals.postsLast7d, icon: Send },
    { label: 'Carros no catálogo', value: data.catalog.active, icon: Car },
  ];

  return (
    <div className="p-4 sm:p-6 space-y-4 sm:space-y-6 max-w-7xl mx-auto">
      {/* Cabeçalho */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-neutral-900 dark:text-white">Grupos de Ofertas</h1>
          <p className="text-xs sm:text-sm text-neutral-500 dark:text-neutral-400 mt-0.5 sm:mt-1">
            Grupos de WhatsApp numerados que o agente cria, enche e alimenta todo dia com ofertas do portal, enquetes e conteúdo.
          </p>
        </div>
        <button
          onClick={() => {
            const next = !form.enabled;
            if (next && !window.confirm(`Ligar o agente dos grupos? Se ainda não existir nenhum grupo, ele cria o "${form.namePrefix} #01" agora e passa a postar nos horários da agenda.`)) return;
            save.mutate({ enabled: next });
          }}
          disabled={save.isPending}
          className={form.enabled
            ? 'inline-flex items-center gap-2 h-9 px-3 rounded-lg text-sm font-medium bg-green-600 text-white hover:bg-green-700 transition-colors'
            : btnPrimary}
        >
          <Power className="h-4 w-4" /> {form.enabled ? 'Agente ligado' : 'Ligar agente'}
        </button>
      </div>

      {flash && <p className={`text-sm ${flash.ok ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>{flash.text}</p>}

      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {kpis.map((k) => {
          const Icon = k.icon;
          return (
            <div key={k.label} className={`${card} p-4 sm:p-5`}>
              <div className="flex items-center justify-between mb-2 sm:mb-3">
                <span className="text-[10px] sm:text-xs font-medium text-neutral-500 dark:text-neutral-400 uppercase tracking-wider truncate">{k.label}</span>
                <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center bg-neutral-100 dark:bg-white/5 text-neutral-600 dark:text-neutral-400">
                  <Icon className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                </div>
              </div>
              <p className="text-xl sm:text-3xl font-bold text-neutral-900 dark:text-white">{k.value.toLocaleString('pt-BR')}</p>
            </div>
          );
        })}
      </div>

      {/* Link de entrada */}
      <div className={`${card} p-4 sm:p-5 flex flex-col md:flex-row md:items-center gap-3`}>
        <div className="w-9 h-9 rounded-lg flex items-center justify-center bg-red-50 dark:bg-red-500/10 text-red-600 shrink-0"><Link2 className="h-4 w-4" /></div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-neutral-900 dark:text-white">Link fixo de entrada</p>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            Use este link no site, Instagram, anúncios e bio. Ele sempre leva ao grupo que está recebendo membros{active ? ` (agora: ${active.name})` : ''}, mesmo quando o agente abre um grupo novo.
          </p>
          <p className="text-sm font-mono text-neutral-800 dark:text-neutral-200 truncate mt-1">{joinUrl}</p>
        </div>
        <div className="flex gap-2">
          <CopyButton text={joinUrl} />
          <a href={joinUrl} target="_blank" rel="noreferrer" className={btn}><ExternalLink className="h-4 w-4" /> Abrir</a>
        </div>
      </div>

      {/* Abas */}
      <div className="flex gap-1 border-b border-neutral-200 dark:border-white/[0.06] overflow-x-auto">
        {([
          ['grupos', 'Grupos'], ['comando', 'Comando ao agente'], ['agenda', 'Agenda e publicações'], ['config', 'Configurações'], ['historico', 'Histórico'],
        ] as const).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)}
            className={`px-3 sm:px-4 py-2 text-sm font-medium border-b-2 -mb-px whitespace-nowrap transition-colors ${tab === k ? 'border-red-600 text-red-600' : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'grupos' && (
        <div className={`${card} overflow-hidden`}>
          <div className="p-4 border-b border-neutral-200 dark:border-white/[0.06] flex flex-wrap items-center gap-2 justify-between">
            <p className="text-sm text-neutral-600 dark:text-neutral-400">
              Lotação: <strong>{form.capacity}</strong> membros por grupo. A contagem é atualizada a cada 30 minutos.
            </p>
            <div className="flex gap-2">
              <button className={btn} disabled={action.isPending}
                onClick={() => action.mutate({ path: '/community/check', msg: 'Atualizando a contagem de membros…' })}>
                <RefreshCw className="h-4 w-4" /> Atualizar membros
              </button>
              <button className={btnPrimary} disabled={action.isPending}
                onClick={() => {
                  if (window.confirm('Abrir o próximo grupo agora? O grupo atual para de receber membros novos (continua recebendo os posts).')) {
                    action.mutate({ path: '/community/groups', msg: 'Criando o próximo grupo…' });
                  }
                }}>
                <Plus className="h-4 w-4" /> Abrir próximo grupo
              </button>
            </div>
          </div>
          {data.groups.length === 0 ? (
            <p className="p-6 text-sm text-neutral-500 dark:text-neutral-400">
              Nenhum grupo ainda. Confira as configurações e clique em <strong>Ligar agente</strong>: o {form.namePrefix} #01 é criado na hora.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wider text-neutral-500 dark:text-neutral-400 border-b border-neutral-200 dark:border-white/[0.06]">
                    <th className="px-4 py-3 font-medium">ID</th>
                    <th className="px-4 py-3 font-medium">Grupo</th>
                    <th className="px-4 py-3 font-medium">Membros</th>
                    <th className="px-4 py-3 font-medium">Situação</th>
                    <th className="px-4 py-3 font-medium hidden md:table-cell">Convite</th>
                    <th className="px-4 py-3 font-medium text-right">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {data.groups.map((g) => {
                    const pct = Math.min(100, Math.round((g.memberCount / form.capacity) * 100));
                    return (
                      <tr key={g.id} className="border-b border-neutral-100 dark:border-white/[0.04] last:border-0">
                        <td className="px-4 py-3 font-mono font-semibold text-neutral-900 dark:text-white">#{String(g.number).padStart(2, '0')}</td>
                        <td className="px-4 py-3">
                          <p className="font-medium text-neutral-900 dark:text-white">{g.name}</p>
                          <p className="text-[11px] text-neutral-400 font-mono">{g.jid}</p>
                        </td>
                        <td className="px-4 py-3 min-w-[140px]">
                          <p className="text-neutral-900 dark:text-white">{g.memberCount.toLocaleString('pt-BR')} <span className="text-neutral-400">/ {form.capacity}</span></p>
                          <div className="h-1.5 bg-neutral-100 dark:bg-white/5 rounded-full mt-1 overflow-hidden">
                            <div className={`h-full rounded-full ${pct >= 90 ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${pct}%` }} />
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span className={`text-xs px-2 py-0.5 rounded-full ${GROUP_STATUS[g.status].cls}`}>{GROUP_STATUS[g.status].label}</span>
                        </td>
                        <td className="px-4 py-3 hidden md:table-cell">
                          {g.inviteLink ? <a href={g.inviteLink} target="_blank" rel="noreferrer" className="text-red-600 hover:underline text-xs">{g.inviteLink.replace('https://', '')}</a> : <span className="text-xs text-neutral-400">—</span>}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex justify-end gap-1 flex-wrap">
                            {g.inviteLink && <CopyButton text={g.inviteLink} />}
                            <button className={btn} title="Gera um link novo e invalida o antigo"
                              onClick={() => window.confirm(`Gerar um link de convite novo para ${g.name}? O link antigo para de funcionar.`) &&
                                action.mutate({ path: `/community/groups/${g.id}/reset-link`, msg: 'Link de convite renovado.' })}>
                              <RefreshCw className="h-4 w-4" />
                            </button>
                            {g.status !== 'archived' ? (
                              <button className={btn} title="Arquivar: o agente para de postar neste grupo"
                                onClick={() => window.confirm(`Arquivar ${g.name}? O agente para de postar nele (o grupo continua existindo no WhatsApp).`) &&
                                  patchGroup.mutate({ id: g.id, body: { status: 'archived' } })}>
                                <Trash2 className="h-4 w-4" />
                              </button>
                            ) : (
                              <button className={btn} onClick={() => patchGroup.mutate({ id: g.id, body: { status: 'full' } })}>Reativar</button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'agenda' && (
        <div className="grid lg:grid-cols-2 gap-4">
          <div className={`${card} p-4 sm:p-5 space-y-4`}>
            <div className="flex items-center gap-2"><CalendarClock className="h-4 w-4 text-red-600" /><h2 className="font-semibold text-neutral-900 dark:text-white">Agenda diária</h2></div>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">Horário de Brasília. Cada horário publica em todos os grupos (ativos e cheios).</p>
            {form.schedule.map((s, i) => (
              <div key={i} className="flex gap-2 items-center">
                <input type="time" value={s.time} className={`${inputCls} w-28`}
                  onChange={(e) => set('schedule', form.schedule.map((x, j) => (j === i ? { ...x, time: e.target.value } : x)))} />
                <select value={s.type} className={inputCls}
                  onChange={(e) => set('schedule', form.schedule.map((x, j) => (j === i ? { ...x, type: e.target.value as PostType } : x)))}>
                  {(['new_offers', 'deals', 'variety', 'content', 'blog'] as PostType[]).map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
                </select>
                <button className={btn} aria-label="Remover horário" onClick={() => set('schedule', form.schedule.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></button>
              </div>
            ))}
            <button className={btn} onClick={() => set('schedule', [...form.schedule, { time: '15:00', type: 'deals' }])}><Plus className="h-4 w-4" /> Adicionar horário</button>

            <div className="pt-3 border-t border-neutral-200 dark:border-white/[0.06] grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Enquete semanal: dia</label>
                <select value={form.pollDay} onChange={(e) => set('pollDay', Number(e.target.value))} className={inputCls}>
                  {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>Enquete: horário</label>
                <input type="time" value={form.pollTime} onChange={(e) => set('pollTime', e.target.value)} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Buscar ofertas no portal às</label>
                <input type="time" value={form.catalogSyncTime} onChange={(e) => set('catalogSyncTime', e.target.value)} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Carros por post</label>
                <input type="number" min={1} value={form.carsPerPost} onChange={(e) => set('carsPerPost', Number(e.target.value))} className={inputCls} />
              </div>
            </div>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">24 horas depois da enquete, o grupo recebe carros dos modelos mais votados (entre 8h e 21h).</p>
            <button className={btnPrimary} disabled={save.isPending}
              onClick={() => save.mutate({ schedule: form.schedule, pollDay: form.pollDay, pollTime: form.pollTime, catalogSyncTime: form.catalogSyncTime, carsPerPost: form.carsPerPost })}>
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Salvar agenda
            </button>
          </div>

          <div className="space-y-4">
            <div className={`${card} p-4 sm:p-5 space-y-3`}>
              <div className="flex items-center gap-2"><Send className="h-4 w-4 text-red-600" /><h2 className="font-semibold text-neutral-900 dark:text-white">Publicar agora</h2></div>
              <p className="text-xs text-neutral-500 dark:text-neutral-400">Dispara uma publicação fora da agenda, em todos os grupos.</p>
              <div className="grid sm:grid-cols-2 gap-2">
                {(['new_offers', 'deals', 'variety', 'content', 'blog', 'poll'] as PostType[]).map((t) => {
                  const Icon = TYPE_ICON[t];
                  return (
                    <button key={t} className={btn} disabled={action.isPending || data.groups.length === 0}
                      onClick={() => window.confirm(`Publicar "${TYPE_LABEL[t]}" agora em todos os grupos?`) &&
                        action.mutate({ path: '/community/run', body: { type: t }, msg: `"${TYPE_LABEL[t]}" na fila. Acompanhe no Histórico.` })}>
                      <Icon className="h-4 w-4" /> {TYPE_LABEL[t]}
                    </button>
                  );
                })}
              </div>
              <div className="pt-3 border-t border-neutral-200 dark:border-white/[0.06] flex items-center justify-between gap-2 flex-wrap">
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  Catálogo: {data.catalog.active.toLocaleString('pt-BR')} carros · {data.catalog.newLast24h} novos em 24h · {data.catalog.priceDropsLast3d} baixaram de preço · última leitura {fmtDate(data.catalog.lastSyncAt)}
                </p>
                <button className={btn} disabled={action.isPending}
                  onClick={() => action.mutate({ path: '/community/sync-catalog', msg: 'Lendo o portal (leva uns 3 minutos)…' })}>
                  <Database className="h-4 w-4" /> Ler portal agora
                </button>
              </div>
            </div>
            <ManualMessage disabled={data.groups.length === 0} onSend={(text, imageUrl) =>
              action.mutate({ path: '/community/message', body: { text, imageUrl }, msg: 'Mensagem na fila de envio.' })} />
          </div>
        </div>
      )}

      {tab === 'comando' && (
        <AgentCommand
          disabled={data.groups.length === 0}
          onSent={() => { notify(true, 'Comando na fila. Acompanhe no Histórico.'); setTimeout(refresh, 3000); }}
        />
      )}

      {tab === 'config' && (
        <div className="grid lg:grid-cols-2 gap-4">
          <div className={`${card} p-4 sm:p-5 space-y-3`}>
            <div className="flex items-center gap-2"><MessagesSquare className="h-4 w-4 text-red-600" /><h2 className="font-semibold text-neutral-900 dark:text-white">Grupos</h2></div>
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2 sm:col-span-1">
                <label className={labelCls}>Nome dos grupos</label>
                <input value={form.namePrefix} onChange={(e) => set('namePrefix', e.target.value)} className={inputCls} />
                <p className="text-[11px] text-neutral-400 mt-1">Fica “{form.namePrefix} #01”, “#02”…</p>
              </div>
              <div className="col-span-2 sm:col-span-1">
                <label className={labelCls}>Lotação por grupo</label>
                <input type="number" min={10} max={1024} value={form.capacity} onChange={(e) => set('capacity', Number(e.target.value))} className={inputCls} />
                <p className="text-[11px] text-neutral-400 mt-1">Limite do WhatsApp: 1.024</p>
              </div>
            </div>
            <InstancePicker value={form.instanceName} onChange={(v) => set('instanceName', v)} />
            <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-300">
              <input type="checkbox" checked={form.adminsOnly} onChange={(e) => set('adminsOnly', e.target.checked)} />
              Só administradores enviam mensagens
            </label>
            <div>
              <label className={labelCls}>Administradores (WhatsApp com DDD, um por linha)</label>
              <textarea rows={3} value={form.adminPhones.join('\n')} placeholder="5534999999999"
                onChange={(e) => set('adminPhones', e.target.value.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean))}
                className={`${inputCls} h-auto py-2`} />
              <p className="text-[11px] text-neutral-400 mt-1">Entram em cada grupo novo como administradores.</p>
            </div>
            <div>
              <label className={labelCls}>Descrição do grupo</label>
              <textarea rows={6} value={form.description} onChange={(e) => set('description', e.target.value)} className={`${inputCls} h-auto py-2`} />
            </div>
            <div>
              <label className={labelCls}>Foto do grupo (link de uma imagem JPG)</label>
              <input value={form.photoUrl ?? ''} onChange={(e) => set('photoUrl', e.target.value || null)} placeholder="https://…" className={inputCls} />
            </div>
            <div className="flex gap-2 flex-wrap">
              <button className={btnPrimary} disabled={save.isPending}
                onClick={() => save.mutate({
                  namePrefix: form.namePrefix, capacity: form.capacity, instanceName: form.instanceName, adminsOnly: form.adminsOnly,
                  adminPhones: form.adminPhones, description: form.description, photoUrl: form.photoUrl ?? '',
                })}>
                <Save className="h-4 w-4" /> Salvar
              </button>
              <button className={btn} disabled={action.isPending || data.groups.length === 0}
                onClick={() => window.confirm('Aplicar descrição, foto e “só administradores” em todos os grupos existentes?') &&
                  action.mutate({ path: '/community/apply-settings', msg: 'Configurações aplicadas nos grupos.' })}>
                Aplicar nos grupos existentes
              </button>
            </div>
          </div>

          <div className={`${card} p-4 sm:p-5 space-y-3`}>
            <div className="flex items-center gap-2"><Bot className="h-4 w-4 text-red-600" /><h2 className="font-semibold text-neutral-900 dark:text-white">Agente de IA dos grupos</h2></div>
            <div>
              <label className={labelCls}>WhatsApp do atendimento nos posts</label>
              <input value={form.ctaPhone} onChange={(e) => set('ctaPhone', e.target.value)} placeholder="5534998121600" className={inputCls} />
              <p className="text-[11px] text-neutral-400 mt-1">
                Cada carro vai com o botão “Quero esse carro”, que abre conversa neste número já com o link do anúncio. O agente SDR atende e o lead entra no CRM.
              </p>
            </div>
            <div>
              <label className={labelCls}>Modelo da OpenAI</label>
              <input value={form.aiModel} onChange={(e) => set('aiModel', e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>Personalidade e regras do agente</label>
              <textarea rows={10} value={form.aiPrompt} onChange={(e) => set('aiPrompt', e.target.value)} className={`${inputCls} h-auto py-2 font-mono text-xs`} />
              <p className="text-[11px] text-neutral-400 mt-1">Se a OpenAI falhar, os posts saem com textos prontos: as ofertas nunca deixam de ser publicadas.</p>
            </div>
            <button className={btnPrimary} disabled={save.isPending}
              onClick={() => save.mutate({ ctaPhone: form.ctaPhone, aiModel: form.aiModel, aiPrompt: form.aiPrompt })}>
              <Save className="h-4 w-4" /> Salvar
            </button>
          </div>
        </div>
      )}

      {tab === 'historico' && (
        <div className={`${card} divide-y divide-neutral-100 dark:divide-white/[0.04]`}>
          {(posts ?? []).length === 0 && <p className="p-6 text-sm text-neutral-500">Nenhuma publicação ainda.</p>}
          {(posts ?? []).map((p) => <PostRow key={p.id} post={p} />)}
        </div>
      )}
    </div>
  );
}

function PostRow({ post }: { post: Post }) {
  const [open, setOpen] = useState(false);
  const Icon = TYPE_ICON[post.type] ?? Send;
  const sends = post.payload?.sends ?? [];
  const isPoll = post.type === 'poll' && Array.isArray(post.payload?.options);
  const { data: results, refetch, isFetching, isError } = useQuery({
    queryKey: ['poll-results', post.id],
    queryFn: () => api.get<{ voters: number; counts: Record<string, number>; unread: number; unavailable: boolean }>(`/community/polls/${post.id}/results`),
    enabled: false,
  });

  return (
    <div className="p-4">
      <button className="w-full flex items-start gap-3 text-left" onClick={() => setOpen(!open)}>
        <div className="w-8 h-8 rounded-lg flex items-center justify-center bg-neutral-100 dark:bg-white/5 text-neutral-600 dark:text-neutral-400 shrink-0"><Icon className="h-4 w-4" /></div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium text-neutral-900 dark:text-white">{post.title ?? TYPE_LABEL[post.type] ?? post.type}</p>
            <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_STYLE[post.status] ?? STATUS_STYLE.skipped}`}>{STATUS_LABEL[post.status] ?? post.status}</span>
            {sends.length > 0 && <span className="text-[11px] text-neutral-400">{sends.filter((s) => s.failed === 0).length}/{sends.length} grupos</span>}
          </div>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 truncate">{fmtDate(post.createdAt)} · {post.body?.split('\n')[0] ?? post.error ?? ''}</p>
        </div>
      </button>
      {open && (
        <div className="mt-3 ml-11 space-y-2">
          {/* eslint-disable-next-line @next/next/no-img-element -- foto externa (S3/portal), sem otimização do Next */}
          {post.imageUrl && <img src={post.imageUrl} alt="" className="h-32 rounded-lg object-cover" />}
          {post.body && <pre className="whitespace-pre-wrap text-xs text-neutral-700 dark:text-neutral-300 bg-neutral-50 dark:bg-white/[0.03] rounded-lg p-3 font-sans">{post.body}</pre>}
          {post.payload?.ads && (
            <ul className="text-xs space-y-1">
              {post.payload.ads.map((a) => (
                <li key={a.id}><a href={a.url} target="_blank" rel="noreferrer" className="text-red-600 hover:underline">{a.title}</a> · R$ {Number(a.price).toLocaleString('pt-BR')}</li>
              ))}
            </ul>
          )}
          {isPoll && (
            <div>
              <button className={btn} onClick={() => refetch()} disabled={isFetching}>
                {isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <BarChart3 className="h-4 w-4" />} Ver votos
              </button>
              {isError && <p className="mt-2 text-xs text-red-600">Não consegui buscar os votos agora. Tente de novo.</p>}
              {results && results.unavailable && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
                  {results.voters > 0 ? 'Resultado parcial: em algum grupo não foi possível ler os votos.' : 'Não foi possível ler os votos desta enquete. Isso não quer dizer que ninguém votou.'}
                </p>
              )}
              {results && results.unread > 0 && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">{results.unread} {results.unread === 1 ? 'voto chegou, mas não pôde ser lido' : 'votos chegaram, mas não puderam ser lidos'}.</p>
              )}
              {results && (results.voters > 0 || (!results.unavailable && results.unread === 0)) && (
                <ul className="mt-2 text-xs space-y-1">
                  <li className="text-neutral-500">{results.voters === 0 ? 'Ninguém votou ainda' : results.voters === 1 ? '1 pessoa votou' : `${results.voters} pessoas votaram`}</li>
                  {Object.entries(results.counts).sort((a, b) => b[1] - a[1]).map(([o, c]) => <li key={o}>{o}: <strong>{c}</strong></li>)}
                </ul>
              )}
            </div>
          )}
          {sends.some((s) => s.failed > 0) && (
            <p className="text-xs text-red-600">Falhas: {sends.filter((s) => s.failed > 0).map((s) => `#${String(s.number).padStart(2, '0')} (${s.error ?? 'erro'})`).join(', ')}</p>
          )}
          {post.error && !sends.length && <p className="text-xs text-red-600">{post.error}</p>}
        </div>
      )}
    </div>
  );
}

interface CommandAd {
  id: number; title: string; year: string | null; km: number | null; price: number;
  city: string | null; sellerName: string | null; photo: string | null; url: string;
}
interface CommandPreview { label: string; intro: string; ads: CommandAd[]; total: number; notes: string[] }

const COMMAND_EXAMPLES = ['Envie 5 Onix 2023', 'Mande 3 HR-V e 2 Compass', 'Strada até 90 mil em Uberlândia', '6 carros mais baratos'];

/** Pedido em texto livre: o agente mostra os carros que achou e só envia depois do ok. */
function AgentCommand({ onSent, disabled }: { onSent: () => void; disabled: boolean }) {
  const [text, setText] = useState('');
  const [asked, setAsked] = useState('');
  const [result, setResult] = useState<CommandPreview | null>(null);
  const [intro, setIntro] = useState('');

  const search = useMutation({
    mutationFn: (t: string) => api.post<CommandPreview>('/community/command/preview', { text: t }),
    onMutate: () => setResult(null),
    onSuccess: (r, t) => { setResult(r); setIntro(r.intro); setAsked(t); },
  });
  const send = useMutation({
    mutationFn: () => api.post('/community/command/send', { text: asked, intro: intro.trim(), adIds: result?.ads.map((a) => a.id) }),
    onSuccess: () => { setResult(null); setText(''); onSent(); },
  });
  const busy = search.isPending || send.isPending;
  const run = () => { if (!busy && text.trim().length > 1) { send.reset(); search.mutate(text.trim()); } };
  const error = (search.error ?? send.error) as Error | null;
  const count = result?.ads.length ?? 0;

  return (
    <div className="space-y-4">
      <div className={`${card} p-4 sm:p-5 space-y-3`}>
        <div className="flex items-center gap-2"><Bot className="h-4 w-4 text-red-600" /><h2 className="font-semibold text-neutral-900 dark:text-white">Comando para o agente</h2></div>
        <label htmlFor="agent-command" className="block text-xs text-neutral-500 dark:text-neutral-400">
          Escreva quais carros enviar. Vale modelo, ano, preço, cidade, quilometragem e quantidade. Nada vai ao grupo antes de você conferir.
        </label>
        <textarea
          id="agent-command" rows={2} maxLength={500} value={text} disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(); } }}
          placeholder="Ex.: envie 5 carros do modelo Onix 2023"
          className={`${inputCls} h-auto py-2`}
        />
        <div className="flex flex-wrap gap-2">
          {COMMAND_EXAMPLES.map((ex) => (
            <button key={ex} type="button" disabled={busy} onClick={() => setText(ex)}
              className="h-8 px-3 rounded-full text-xs border border-neutral-200 dark:border-white/10 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-white/5 disabled:opacity-40">
              {ex}
            </button>
          ))}
        </div>
        <button className={btnPrimary} disabled={busy || text.trim().length < 2} onClick={run}>
          {search.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Car className="h-4 w-4" />} {search.isPending ? 'Buscando e conferindo fotos…' : 'Buscar carros'}
        </button>
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error.message}</p>}
      </div>

      {result && (
        <div className={`${card} p-4 sm:p-5 space-y-4`}>
          <div>
            <h3 className="font-semibold text-neutral-900 dark:text-white">{result.label}</h3>
            {count > 0 && (
              <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
                {count} {count === 1 ? 'carro escolhido' : 'carros escolhidos'} de {result.total.toLocaleString('pt-BR')} que atendem ao pedido.
              </p>
            )}
            {result.notes.map((n) => <p key={n} className="text-sm text-amber-700 dark:text-amber-400 mt-1">{n}</p>)}
          </div>

          {count > 0 && (
            <>
              <div>
                <label htmlFor="agent-intro" className={labelCls}>Mensagem de abertura</label>
                <textarea id="agent-intro" rows={3} maxLength={1000} value={intro} onChange={(e) => setIntro(e.target.value)} className={`${inputCls} h-auto py-2`} />
              </div>
              <ul className="grid lg:grid-cols-2 2xl:grid-cols-3 gap-3">
                {result.ads.map((a) => (
                  <li key={a.id} className="flex gap-3 p-2 rounded-lg border border-neutral-200 dark:border-white/10">
                    {/* eslint-disable-next-line @next/next/no-img-element -- foto externa (S3 do portal), sem otimização do Next */}
                    {a.photo && <img src={a.photo} alt="" loading="lazy" className="w-24 h-20 rounded-md object-cover shrink-0" />}
                    <div className="min-w-0 flex-1 text-xs text-neutral-500 dark:text-neutral-400">
                      <a href={a.url} target="_blank" rel="noreferrer" className="text-sm font-medium text-neutral-900 dark:text-white line-clamp-2 hover:underline">{a.title}</a>
                      <p>{[a.year, a.km != null ? `${a.km.toLocaleString('pt-BR')} km` : null, a.city].filter(Boolean).join(' · ')}</p>
                      <p className="text-sm font-semibold text-neutral-900 dark:text-white">R$ {a.price.toLocaleString('pt-BR')}</p>
                    </div>
                    <button type="button" disabled={busy} aria-label={`Tirar ${a.title} da lista`} title="Tirar da lista"
                      onClick={() => setResult({ ...result, ads: result.ads.filter((x) => x.id !== a.id) })}
                      className="self-start h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-neutral-400 hover:text-red-600 hover:bg-neutral-100 dark:hover:bg-white/5 disabled:opacity-40">
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <button className={btnPrimary} disabled={busy || disabled || !intro.trim()}
                  onClick={() => window.confirm(`Enviar ${count} ${count === 1 ? 'carro' : 'carros'} agora para todos os grupos?`) && send.mutate()}>
                  {send.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Enviar {count} {count === 1 ? 'carro' : 'carros'} ao grupo
                </button>
                <button className={btn} disabled={busy} onClick={() => search.mutate(asked)}><RefreshCw className="h-4 w-4" /> Buscar outros</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ManualMessage({ onSend, disabled }: { onSend: (text: string, imageUrl?: string) => void; disabled: boolean }) {
  const [text, setText] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  return (
    <div className={`${card} p-4 sm:p-5 space-y-3`}>
      <div className="flex items-center gap-2"><MessagesSquare className="h-4 w-4 text-red-600" /><h2 className="font-semibold text-neutral-900 dark:text-white">Mensagem manual</h2></div>
      <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="Escreva um aviso para todos os grupos…" className={`${inputCls} h-auto py-2`} />
      <input value={imageUrl} onChange={(e) => setImageUrl(e.target.value)} placeholder="Link de imagem (opcional)" className={inputCls} />
      <button className={btnPrimary} disabled={disabled || !text.trim()}
        onClick={() => {
          if (!window.confirm('Enviar esta mensagem para todos os grupos?')) return;
          onSend(text.trim(), imageUrl.trim() || undefined);
          setText(''); setImageUrl('');
        }}>
        <Send className="h-4 w-4" /> Enviar para todos os grupos
      </button>
    </div>
  );
}

function InstancePicker({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const { data } = useQuery({
    queryKey: ['instances-for-groups'],
    queryFn: () => api.get<Instance[] | { instances: Instance[] }>('/instances'),
  });
  const list = (Array.isArray(data) ? data : data?.instances ?? [])
    .filter((i) => (i.provider ?? 'evolution') === 'evolution')
    .map((i) => i.name ?? i.instanceName ?? '')
    .filter(Boolean);
  return (
    <div>
      <label className={labelCls}>Número que cria e posta nos grupos</label>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} className={inputCls}>
        <option value="">Automático (WhatsApp Evolution conectado)</option>
        {list.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </div>
  );
}
