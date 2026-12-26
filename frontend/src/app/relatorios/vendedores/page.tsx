'use client';

import { Fragment, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { ChevronDown, ChevronRight, Download, Search, Send, Store, MessageSquare, AlertTriangle, RotateCw } from 'lucide-react';

interface NotificationRow {
  id: string;
  leadId: string | null;
  leadName: string | null;
  leadPhone: string | null;
  vehicleUrl: string | null;
  sellerName: string | null;
  sellerPhone: string | null;
  sellerEmail: string | null;
  groupName: string | null;
  destination: string;
  destinationType: string;
  channel: string | null;
  status: string;
  error: string | null;
  reason: string | null;
  createdAt: string;
  apiStatus: string | null;
  apiLeadId: string | null;
  apiError: string | null;
}

interface LeadApiSummary {
  registered: number;
  unconfirmed: number;
  failed: number;
  problems: {
    id: string;
    leadName: string | null;
    leadPhone: string | null;
    vehicleUrl: string | null;
    status: string;
    error: string | null;
    createdAt: string;
  }[];
}

interface NotificationsResponse {
  from: string;
  to: string;
  truncated: boolean;
  notifications: NotificationRow[];
}

interface SellerGroup {
  key: string;
  name: string;
  email: string | null;
  phone: string | null;
  groupName: string | null;
  leads: number;
  sent: number;
  failed: number;
  lastSentAt: string | null;
  rows: NotificationRow[];
}

const TZ = 'America/Sao_Paulo';

function toInputDate(d: Date): string {
  // en-CA formats as YYYY-MM-DD
  return d.toLocaleDateString('en-CA', { timeZone: TZ });
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('pt-BR', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

function formatPhone(p: string | null): string {
  if (!p) return '—';
  const d = p.replace(/\D/g, '');
  const m = d.match(/^55(\d{2})(\d{4,5})(\d{4})$/);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : p;
}

const leadKey = (r: NotificationRow) => r.leadId || r.leadPhone || r.id;
const sellerKey = (r: NotificationRow) =>
  (r.sellerEmail || r.sellerPhone || r.sellerName || r.destination).toLowerCase();

function channelLabel(r: NotificationRow): string {
  if (r.channel === 'backfill') return 'Histórico (estimado)';
  if (r.destinationType === 'seller_group') return 'Grupo WhatsApp';
  if (r.channel === 'cloud_api') return 'Template (Cloud API)';
  if (r.channel === 'evolution') return 'Texto (Evolution)';
  return 'Telefone';
}

// Leads enviados antes deste registro existir não têm resposta guardada.
function apiLabel(status: string | null): { text: string; className: string } {
  if (status === 'registered') return { text: 'Entrou', className: 'text-green-600 dark:text-green-400' };
  if (status === 'unconfirmed') return { text: 'Sem confirmação', className: 'text-amber-600 dark:text-amber-400' };
  if (status === 'failed') return { text: 'Falhou', className: 'text-red-600 dark:text-red-400' };
  return { text: 'Sem registro', className: 'text-neutral-400' };
}

function csvCell(v: string | number | null | undefined): string {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default function SellerReportPage() {
  const today = new Date();
  const [from, setFrom] = useState(toInputDate(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [to, setTo] = useState(toInputDate(today));
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);

  const validRange = !!from && !!to && from <= to;

  const { data, isLoading, error } = useQuery<NotificationsResponse>({
    queryKey: ['seller-notifications', from, to],
    queryFn: () => api.get(`/admin/seller-notifications?from=${from}&to=${to}`),
    enabled: validRange,
  });

  const { data: apiLog, error: apiLogError } = useQuery<LeadApiSummary>({
    queryKey: ['lead-api-logs', from, to],
    queryFn: () => api.get(`/admin/lead-api-logs?from=${from}&to=${to}`),
    enabled: validRange,
  });

  const queryClient = useQueryClient();
  const [resendError, setResendError] = useState<Record<string, string>>({});
  const resend = useMutation({
    mutationFn: (id: string) => api.post(`/admin/seller-notifications/${id}/resend`),
    onMutate: (id) => setResendError(e => { const { [id]: _, ...rest } = e; return rest; }),
    onError: (err, id) => {
      // api.ts throws "API <status>: <text> - <body>"; show the backend's { error }
      const msg = (err as Error).message;
      let text = msg;
      try { text = JSON.parse(msg.slice(msg.indexOf('{'))).error || msg; } catch { /* keep raw */ }
      setResendError(e => ({ ...e, [id]: text }));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['seller-notifications'] }),
  });

  const [bulkMsg, setBulkMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const resendAll = useMutation({
    mutationFn: () => api.post<{ started: boolean; total: number }>('/admin/seller-notifications/resend-failed', { from, to }),
    onMutate: () => setBulkMsg(null),
    onSuccess: (r) => {
      setBulkMsg(r.total === 0
        ? { ok: true, text: 'Nenhuma falha pendente neste período.' }
        : { ok: true, text: `Reenviando ${r.total} envio(s) com falha, um por vez. Atualize em alguns minutos para ver o resultado.` });
      setTimeout(() => queryClient.invalidateQueries({ queryKey: ['seller-notifications'] }), 15_000);
    },
    onError: (err) => {
      const msg = (err as Error).message;
      let text = msg;
      try { text = JSON.parse(msg.slice(msg.indexOf('{'))).error || msg; } catch { /* keep raw */ }
      setBulkMsg({ ok: false, text });
    },
  });

  // Failed rows later delivered to the same destination (e.g. via "Reenviar")
  // no longer count as failures and don't show the button again.
  const resolvedIds = useMemo(() => {
    const rows = data?.notifications ?? [];
    const lastSent = new Map<string, string>();
    for (const r of rows) {
      if (r.status !== 'sent') continue;
      const k = `${leadKey(r)}|${r.destination}`;
      if (!lastSent.has(k) || r.createdAt > lastSent.get(k)!) lastSent.set(k, r.createdAt);
    }
    return new Set(rows
      .filter(r => r.status !== 'sent' && (lastSent.get(`${leadKey(r)}|${r.destination}`) ?? '') > r.createdAt)
      .map(r => r.id));
  }, [data]);

  const sellers = useMemo<SellerGroup[]>(() => {
    const map = new Map<string, SellerGroup>();
    for (const r of data?.notifications ?? []) {
      const key = sellerKey(r);
      let g = map.get(key);
      if (!g) {
        g = {
          key,
          name: r.sellerName?.trim() || r.groupName || (r.sellerPhone ? formatPhone(r.sellerPhone) : 'Vendedor sem nome'),
          email: r.sellerEmail,
          phone: r.sellerPhone,
          groupName: r.groupName,
          leads: 0, sent: 0, failed: 0, lastSentAt: null, rows: [],
        };
        map.set(key, g);
      }
      g.rows.push(r);
      if (r.status === 'sent') {
        g.sent++;
        if (!g.lastSentAt || r.createdAt > g.lastSentAt) g.lastSentAt = r.createdAt;
      } else if (!resolvedIds.has(r.id)) {
        g.failed++;
      }
    }
    for (const g of map.values()) {
      g.leads = new Set(g.rows.filter(r => r.status === 'sent').map(leadKey)).size;
    }
    return [...map.values()].sort((a, b) => b.leads - a.leads || b.failed - a.failed);
  }, [data, resolvedIds]);

  // '' = todos os vendedores
  const [sellerFilter, setSellerFilter] = useState('');
  const selectedSeller = sellers.find(s => s.key === sellerFilter) ?? null;

  const filtered = useMemo(() => {
    const base = selectedSeller ? [selectedSeller] : sellers;
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(s =>
      [s.name, s.email, s.phone, s.groupName].some(v => v?.toLowerCase().includes(q)),
    );
  }, [sellers, selectedSeller, search]);

  // A exportação segue só o seletor de vendedor: "Todos" exporta tudo do período.
  const exportSellers = selectedSeller ? [selectedSeller] : sellers;

  const totals = useMemo(() => {
    const rows = filtered.flatMap(s => s.rows);
    const sentRows = rows.filter(r => r.status === 'sent');
    return {
      leads: new Set(sentRows.map(leadKey)).size,
      sellers: filtered.filter(s => s.leads > 0).length,
      templates: sentRows.filter(r => r.channel === 'cloud_api').length,
      failed: rows.filter(r => r.status !== 'sent' && !resolvedIds.has(r.id)).length,
      backfill: sentRows.filter(r => r.channel === 'backfill').length,
    };
  }, [filtered, resolvedIds]);

  const exportCsv = () => {
    const header = ['Data/hora', 'Vendedor', 'E-mail vendedor', 'Telefone vendedor', 'Grupo', 'Lead', 'Telefone lead', 'Veículo', 'Canal', 'Status', 'Erro', 'API AutosCar', 'Nº na API', 'Erro da API'];
    const lines = exportSellers.flatMap(s => s.rows).map(r => [
      formatDateTime(r.createdAt), r.sellerName, r.sellerEmail, r.sellerPhone, r.groupName,
      r.leadName, r.leadPhone, r.vehicleUrl, channelLabel(r), r.status === 'sent' ? 'Enviado' : 'Falhou', r.error,
      apiLabel(r.apiStatus).text, r.apiLeadId, r.apiError,
    ].map(csvCell).join(';'));
    // BOM so Excel opens UTF-8 accents correctly
    const blob = new Blob(['﻿' + [header.join(';'), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug = selectedSeller
      ? selectedSeller.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'vendedor'
      : 'todos';
    a.download = `leads-por-vendedor_${slug}_${from}_a_${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const kpis = [
    { label: 'Leads enviados', value: totals.leads, icon: Send, tone: 'red' },
    { label: 'Vendedores', value: totals.sellers, icon: Store, tone: 'neutral' },
    { label: 'Templates enviados', value: totals.templates, icon: MessageSquare, tone: 'green' },
    { label: 'Falhas de envio', value: totals.failed, icon: AlertTriangle, tone: totals.failed > 0 ? 'amber' : 'neutral' },
  ];
  const toneClass: Record<string, string> = {
    red: 'bg-red-50 dark:bg-red-500/10 text-red-600 dark:text-red-400',
    green: 'bg-green-50 dark:bg-green-500/10 text-green-600 dark:text-green-400',
    amber: 'bg-amber-50 dark:bg-amber-500/10 text-amber-600 dark:text-amber-400',
    neutral: 'bg-neutral-100 dark:bg-white/5 text-neutral-600 dark:text-neutral-400',
  };

  return (
    <div className="p-4 sm:p-6 space-y-4 sm:space-y-6 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-neutral-900 dark:text-white">Leads por Vendedor</h1>
          <p className="text-xs sm:text-sm text-neutral-500 dark:text-neutral-400 mt-0.5 sm:mt-1">
            Leads que o agente enviou para cada vendedor (template no WhatsApp ou grupo da loja)
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          <Input type="date" value={from} onChange={e => setFrom(e.target.value)}
            className="flex-1 sm:flex-none sm:w-36 bg-neutral-50 dark:bg-white/5 border-neutral-200 dark:border-white/10 text-sm h-9" />
          <span className="text-neutral-400 dark:text-neutral-500 text-xs sm:text-sm">até</span>
          <Input type="date" value={to} onChange={e => setTo(e.target.value)}
            className="flex-1 sm:flex-none sm:w-36 bg-neutral-50 dark:bg-white/5 border-neutral-200 dark:border-white/10 text-sm h-9" />
          <select value={selectedSeller ? sellerFilter : ''} onChange={e => { setSellerFilter(e.target.value); setExpanded(e.target.value || null); }}
            aria-label="Filtrar e exportar por vendedor"
            className="flex-1 sm:flex-none sm:w-56 h-9 px-2 rounded-md text-sm bg-neutral-50 dark:bg-white/5 border border-neutral-200 dark:border-white/10 text-neutral-900 dark:text-white">
            <option value="">Todos os vendedores</option>
            {sellers.map(s => (
              <option key={s.key} value={s.key}>{s.name} ({s.leads})</option>
            ))}
          </select>
          <button
            onClick={() => {
              if (window.confirm('Reenviar todos os envios com falha deste período (grupos dos vendedores, telefones e grupo geral)? Confirme antes que o WhatsApp dos grupos (Evolution) está conectado.')) resendAll.mutate();
            }}
            disabled={!validRange || resendAll.isPending}
            className="inline-flex items-center gap-2 h-9 px-3 rounded-lg text-sm font-medium border border-neutral-200 dark:border-white/10 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/5 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
            <RotateCw className={`h-4 w-4 ${resendAll.isPending ? 'animate-spin' : ''}`} /> Reenviar falhas
          </button>
          <button onClick={exportCsv} disabled={!exportSellers.length}
            className="inline-flex items-center gap-2 h-9 px-3 rounded-lg text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
            <Download className="h-4 w-4" /> {selectedSeller ? 'Exportar vendedor' : 'Exportar tudo'}
          </button>
        </div>
      </div>

      {bulkMsg && (
        <p className={`text-sm ${bulkMsg.ok ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>{bulkMsg.text}</p>
      )}
      {!validRange && (
        <p className="text-sm text-amber-600 dark:text-amber-400">A data inicial precisa ser anterior ou igual à final.</p>
      )}
      {error && (
        <p className="text-sm text-red-600 dark:text-red-400">Erro ao carregar o relatório: {(error as Error).message}</p>
      )}
      {totals.backfill > 0 && (
        <p className="text-xs sm:text-sm text-neutral-500 dark:text-neutral-400 bg-neutral-50 dark:bg-white/[0.03] border border-neutral-200 dark:border-white/[0.06] rounded-lg px-3 py-2">
          Inclui {totals.backfill.toLocaleString('pt-BR')} envio(s) de <strong>histórico estimado</strong>, anteriores a 10/11/2026: o vendedor
          foi identificado pelo dono atual do anúncio e pode não ter recebido o lead diretamente.
        </p>
      )}
      {data?.truncated && (
        <p className="text-sm text-amber-600 dark:text-amber-400">O período tem mais de 5.000 envios; mostrando os mais recentes. Reduza o intervalo de datas.</p>
      )}

      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {kpis.map(k => {
          const Icon = k.icon;
          return (
            <div key={k.label} className="bg-white dark:bg-[#141414] rounded-xl p-4 sm:p-5 border border-neutral-200 dark:border-white/[0.06] shadow-sm">
              <div className="flex items-center justify-between mb-2 sm:mb-3">
                <span className="text-[10px] sm:text-xs font-medium text-neutral-500 dark:text-neutral-400 uppercase tracking-wider truncate">{k.label}</span>
                <div className={`w-7 h-7 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center shrink-0 ml-2 ${toneClass[k.tone]}`}>
                  <Icon className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                </div>
              </div>
              <p className="text-xl sm:text-3xl font-bold text-neutral-900 dark:text-white">{k.value.toLocaleString('pt-BR')}</p>
            </div>
          );
        })}
      </div>

      {/* API da AutosCar */}
      {validRange && (
        <div className="bg-white dark:bg-[#141414] rounded-xl border border-neutral-200 dark:border-white/[0.06] shadow-sm p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
            <h2 className="font-semibold text-neutral-900 dark:text-white">API da AutosCar</h2>
            {apiLogError ? (
              <span className="text-red-600 dark:text-red-400">Erro ao carregar: {(apiLogError as Error).message}</span>
            ) : !apiLog ? (
              <span className="text-neutral-400">Carregando...</span>
            ) : (
              <>
                <span className="text-green-600 dark:text-green-400">Entraram: {apiLog.registered.toLocaleString('pt-BR')}</span>
                <span className="text-amber-600 dark:text-amber-400">Sem confirmação: {apiLog.unconfirmed.toLocaleString('pt-BR')}</span>
                <span className="text-red-600 dark:text-red-400">Falharam: {apiLog.failed.toLocaleString('pt-BR')}</span>
                <span className="text-xs text-neutral-500 dark:text-neutral-400">Todos os vendedores, desde que o registro foi ativado</span>
              </>
            )}
          </div>
          {!!apiLog?.problems.length && (
            <div className="overflow-auto max-h-64">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-neutral-500 dark:text-neutral-400">
                    <th className="py-2 pr-4 font-medium">Data/hora</th>
                    <th className="py-2 pr-4 font-medium">Lead</th>
                    <th className="py-2 pr-4 font-medium">Telefone</th>
                    <th className="py-2 pr-4 font-medium">Link</th>
                    <th className="py-2 font-medium">Resultado</th>
                  </tr>
                </thead>
                <tbody>
                  {apiLog.problems.map(p => (
                    <tr key={p.id} className="border-t border-neutral-200/70 dark:border-white/[0.04] text-neutral-700 dark:text-neutral-300">
                      <td className="py-2 pr-4 whitespace-nowrap">{formatDateTime(p.createdAt)}</td>
                      <td className="py-2 pr-4">{p.leadName || '—'}</td>
                      <td className="py-2 pr-4 whitespace-nowrap">{formatPhone(p.leadPhone)}</td>
                      <td className="py-2 pr-4 max-w-[260px] truncate">{p.vehicleUrl?.replace(/^https?:\/\/(www\.)?/, '') || '—'}</td>
                      <td className={`py-2 ${apiLabel(p.status).className}`} title={p.error ?? undefined}>
                        {apiLabel(p.status).text}{p.error ? ` — ${p.error.slice(0, 80)}` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Seller table */}
      <div className="bg-white dark:bg-[#141414] rounded-xl border border-neutral-200 dark:border-white/[0.06] shadow-sm overflow-hidden">
        <div className="p-4 border-b border-neutral-200 dark:border-white/[0.06] flex items-center gap-2">
          <Search className="h-4 w-4 text-neutral-400" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar vendedor, e-mail ou telefone..."
            className="flex-1 bg-transparent text-sm outline-none text-neutral-900 dark:text-white placeholder:text-neutral-400" />
          <span className="text-xs text-neutral-400">{filtered.length} vendedor(es)</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-neutral-500 dark:text-neutral-400 border-b border-neutral-200 dark:border-white/[0.06]">
                <th className="px-4 py-3 font-medium">Vendedor</th>
                <th className="px-4 py-3 font-medium hidden md:table-cell">Contato</th>
                <th className="px-4 py-3 font-medium text-right">Leads</th>
                <th className="px-4 py-3 font-medium text-right hidden sm:table-cell">Envios</th>
                <th className="px-4 py-3 font-medium text-right">Falhas</th>
                <th className="px-4 py-3 font-medium hidden lg:table-cell">Último envio</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-neutral-400">Carregando...</td></tr>
              )}
              {!isLoading && validRange && !filtered.length && (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-neutral-400">Nenhum lead enviado a vendedores no período</td></tr>
              )}
              {filtered.map(s => {
                const isOpen = expanded === s.key;
                return (
                  <Fragment key={s.key}>
                    <tr onClick={() => setExpanded(isOpen ? null : s.key)}
                      className="border-b border-neutral-100 dark:border-white/[0.04] hover:bg-neutral-50 dark:hover:bg-white/[0.03] cursor-pointer">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          {isOpen ? <ChevronDown className="h-4 w-4 text-neutral-400 shrink-0" /> : <ChevronRight className="h-4 w-4 text-neutral-400 shrink-0" />}
                          <div className="min-w-0">
                            <p className="font-medium text-neutral-900 dark:text-white truncate">{s.name}</p>
                            {s.groupName && <p className="text-xs text-neutral-500 truncate">Grupo: {s.groupName}</p>}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 hidden md:table-cell text-xs text-neutral-500 dark:text-neutral-400">
                        <p>{formatPhone(s.phone)}</p>
                        {s.email && <p className="truncate max-w-[240px]">{s.email}</p>}
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-neutral-900 dark:text-white">{s.leads}</td>
                      <td className="px-4 py-3 text-right hidden sm:table-cell text-neutral-600 dark:text-neutral-300">{s.sent}</td>
                      <td className="px-4 py-3 text-right">
                        {s.failed > 0
                          ? <Badge variant="secondary" className="bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400">{s.failed}</Badge>
                          : <span className="text-neutral-400">0</span>}
                      </td>
                      <td className="px-4 py-3 hidden lg:table-cell text-xs text-neutral-500 dark:text-neutral-400">
                        {s.lastSentAt ? formatDateTime(s.lastSentAt) : '—'}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="bg-neutral-50/60 dark:bg-white/[0.02]">
                        <td colSpan={6} className="px-4 py-3">
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-left text-neutral-500 dark:text-neutral-400">
                                  <th className="py-2 pr-4 font-medium">Data/hora</th>
                                  <th className="py-2 pr-4 font-medium">Lead</th>
                                  <th className="py-2 pr-4 font-medium">Telefone</th>
                                  <th className="py-2 pr-4 font-medium">Veículo</th>
                                  <th className="py-2 pr-4 font-medium">Canal</th>
                                  <th className="py-2 pr-4 font-medium">API AutosCar</th>
                                  <th className="py-2 font-medium">Status</th>
                                </tr>
                              </thead>
                              <tbody>
                                {s.rows.map(r => (
                                  <tr key={r.id} className="border-t border-neutral-200/70 dark:border-white/[0.04] text-neutral-700 dark:text-neutral-300">
                                    <td className="py-2 pr-4 whitespace-nowrap">{formatDateTime(r.createdAt)}</td>
                                    <td className="py-2 pr-4">{r.leadName || '—'}</td>
                                    <td className="py-2 pr-4 whitespace-nowrap">{formatPhone(r.leadPhone)}</td>
                                    <td className="py-2 pr-4 max-w-[220px] truncate">
                                      {r.vehicleUrl
                                        ? <a href={r.vehicleUrl} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}
                                            className="text-red-600 dark:text-red-400 hover:underline">{r.vehicleUrl.replace(/^https?:\/\/(www\.)?/, '')}</a>
                                        : '—'}
                                    </td>
                                    <td className="py-2 pr-4 whitespace-nowrap">{channelLabel(r)}</td>
                                    <td className={`py-2 pr-4 whitespace-nowrap ${apiLabel(r.apiStatus).className}`} title={r.apiError ?? undefined}>
                                      {apiLabel(r.apiStatus).text}{r.apiLeadId ? ` (nº ${r.apiLeadId})` : ''}
                                    </td>
                                    <td className="py-2" title={r.error ?? undefined}>
                                      {r.status === 'sent'
                                        ? <span className="text-green-600 dark:text-green-400">Enviado{r.reason === 'resend' ? ' (reenvio)' : ''}</span>
                                        : (
                                          <div className="flex flex-wrap items-center gap-2">
                                            <span className={resolvedIds.has(r.id) ? 'text-neutral-400 line-through' : 'text-amber-600 dark:text-amber-400'}>
                                              Falhou{r.error ? ` — ${r.error.slice(0, 80)}` : ''}
                                            </span>
                                            {resolvedIds.has(r.id)
                                              ? <span className="text-green-600 dark:text-green-400">Reenviado</span>
                                              : (
                                                <button type="button"
                                                  onClick={e => { e.stopPropagation(); resend.mutate(r.id); }}
                                                  disabled={resend.isPending}
                                                  className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium border border-red-200 dark:border-red-500/30 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
                                                  <RotateCw className={`h-3 w-3 ${resend.isPending && resend.variables === r.id ? 'animate-spin' : ''}`} />
                                                  {resend.isPending && resend.variables === r.id ? 'Reenviando...' : 'Reenviar'}
                                                </button>
                                              )}
                                            {resendError[r.id] && <span className="text-red-600 dark:text-red-400">{resendError[r.id]}</span>}
                                          </div>
                                        )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
