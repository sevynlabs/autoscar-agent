'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { api } from '@/lib/api';

interface Tally { label: string; offers: number; clicks: number; leads: number }
interface CarRow extends Omit<Tally, 'label'> {
  id: number; title: string; year: string | null; price: number; city: string | null; sellerName: string | null; photo: string | null; active: boolean;
}
interface Poll {
  id: string; createdAt: string; question: string; voters: number; updatedAt: string | null; options: { label: string; votes: number }[];
}
interface Insights {
  days: number;
  linkMode: 'site' | 'tracked';
  funnel: {
    joinClicks: number; members: number; joined: number; left: number; offers: number; adClicks: number;
    carsClicked: number; contacts: number; leads: number; leadsToSeller: number; memberLeads: number;
  };
  joinSources: { source: string; n: number }[];
  cars: CarRow[];
  models: Tally[]; years: Tally[]; prices: Tally[]; cities: Tally[];
  polls: Poll[];
}

const card = 'bg-white dark:bg-[#141414] rounded-xl border border-neutral-200 dark:border-white/[0.06] shadow-sm';
const muted = 'text-neutral-500 dark:text-neutral-400';
const ink = 'text-neutral-900 dark:text-white';
const nf = (n: number) => n.toLocaleString('pt-BR');
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : '—');

function Bars({ title, hint, rows, metric }: { title: string; hint?: string; rows: Tally[]; metric: 'clicks' | 'leads' }) {
  const shown = rows.filter((r) => r[metric] > 0).sort((a, b) => b[metric] - a[metric]);
  const max = Math.max(1, ...shown.map((r) => r[metric]));
  return (
    <section className={`${card} p-4 sm:p-5`}>
      <h3 className={`text-sm font-semibold ${ink}`}>{title}</h3>
      {hint && <p className={`text-xs ${muted} mt-0.5`}>{hint}</p>}
      {shown.length === 0 ? (
        <p className={`text-sm ${muted} mt-4`}>Ainda sem dados neste período.</p>
      ) : (
        <ul className="mt-3 space-y-2.5">
          {shown.map((r) => (
            <li key={r.label} title={`${r.label}: ${nf(r.offers)} ofertas, ${nf(r.clicks)} cliques, ${nf(r.leads)} contatos`}>
              <div className="flex justify-between gap-3 text-sm">
                <span className={`truncate ${ink}`}>{r.label}</span>
                <span className={`tabular-nums shrink-0 ${ink}`}>{nf(r[metric])}</span>
              </div>
              <div className="h-2 mt-1">
                <div className="h-full rounded-r bg-[#2a78d6] dark:bg-[#3987e5]" style={{ width: `${Math.max(1.5, (r[metric] / max) * 100)}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function ResultsTab() {
  const [days, setDays] = useState(30);
  const { data, error } = useQuery({
    queryKey: ['community-insights', days],
    queryFn: () => api.get<Insights>(`/community/insights?days=${days}`),
    refetchInterval: 60_000,
    placeholderData: (prev) => prev,
  });

  if (!data) {
    return (
      <div className={`flex items-center gap-2 text-sm ${muted}`}>
        {error ? <span className="text-red-600">Erro ao carregar: {(error as Error).message}</span> : <><Loader2 className="h-4 w-4 animate-spin" /> Carregando resultados…</>}
      </div>
    );
  }

  const f = data.funnel;
  const counting = data.linkMode === 'tracked';
  const metric = f.adClicks > 0 ? 'clicks' : 'leads';
  const by = metric === 'clicks' ? 'cliques' : 'contatos';
  const steps = [
    { label: 'Cliques no convite', value: nf(f.joinClicks), note: 'no link fixo de entrada' },
    { label: 'Membros agora', value: nf(f.members), note: `${nf(f.joined)} vistos pela 1ª vez, ${nf(f.left)} saíram` },
    { label: 'Ofertas enviadas', value: nf(f.offers), note: 'carros postados' },
    { label: 'Cliques em carros', value: counting || f.adClicks ? nf(f.adClicks) : '—', note: counting || f.adClicks ? `em ${nf(f.carsClicked)} carros` : 'contagem desligada' },
    { label: 'Chamaram no WhatsApp', value: nf(f.leads), note: `pessoas, ${nf(f.contacts)} pedidos de carro` },
    { label: 'Enviados ao vendedor', value: nf(f.leadsToSeller), note: `${pct(f.leadsToSeller, f.leads)} de quem chamou` },
  ];

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={`text-sm ${muted}`}>Do convite até o vendedor: o que o grupo está gerando.</p>
        <div className="flex gap-1" role="group" aria-label="Período">
          {[7, 30, 90].map((d) => (
            <button key={d} onClick={() => setDays(d)} aria-pressed={days === d}
              className={`h-8 px-3 rounded-md text-sm font-medium transition-colors ${days === d ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-900' : `${muted} hover:bg-neutral-100 dark:hover:bg-white/5`}`}>
              {d} dias
            </button>
          ))}
        </div>
      </div>

      <dl className={`${card} grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6`}>
        {steps.map((s) => (
          <div key={s.label} className="p-4">
            <dt className={`text-xs ${muted}`}>{s.label}</dt>
            <dd className={`text-2xl font-bold mt-1 ${ink}`}>{s.value}</dd>
            <dd className={`text-xs mt-0.5 ${muted}`}>{s.note}</dd>
          </div>
        ))}
      </dl>
      {f.memberLeads > 0 && (
        <p className={`text-sm ${muted}`}>
          Além desses, <strong className={ink}>{nf(f.memberLeads)}</strong> contatos são de membros do grupo que chamaram por outro caminho, sem o link da oferta.
        </p>
      )}

      <section className={`${card} overflow-hidden`}>
        <div className="p-4 sm:p-5 pb-3">
          <h3 className={`text-sm font-semibold ${ink}`}>Carros com mais interesse</h3>
          <p className={`text-xs ${muted} mt-0.5`}>Ordem: quem gerou mais contatos e, depois, mais cliques.</p>
        </div>
        {data.cars.length === 0 ? (
          <p className={`px-5 pb-5 text-sm ${muted}`}>Nenhum clique ou contato do grupo neste período ainda.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className={`text-left text-xs ${muted} border-y border-neutral-200 dark:border-white/[0.06]`}>
                  <th className="px-4 py-2 font-medium">Carro</th>
                  <th className="px-4 py-2 font-medium text-right hidden sm:table-cell">Preço</th>
                  <th className="px-4 py-2 font-medium text-right">Cliques</th>
                  <th className="px-4 py-2 font-medium text-right">Contatos</th>
                </tr>
              </thead>
              <tbody>
                {data.cars.map((c) => (
                  <tr key={c.id} className="border-b border-neutral-100 dark:border-white/[0.04] last:border-0">
                    <td className="px-4 py-2.5">
                      <a href={`https://www.autoscar.com.br/carros/${c.id}`} target="_blank" rel="noreferrer" className={`font-medium hover:underline ${ink}`}>{c.title}</a>
                      <p className={`text-xs ${muted}`}><span className="sm:hidden">R$ {nf(c.price)} · </span>{[c.year, c.city, c.sellerName].filter(Boolean).join(' · ')}{c.active ? '' : ' · saiu do portal'}</p>
                    </td>
                    <td className={`px-4 py-2.5 text-right tabular-nums whitespace-nowrap hidden sm:table-cell ${ink}`}>R$ {nf(c.price)}</td>
                    <td className={`px-4 py-2.5 text-right tabular-nums ${ink}`}>{nf(c.clicks)}</td>
                    <td className={`px-4 py-2.5 text-right tabular-nums ${ink}`}>{nf(c.leads)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid md:grid-cols-2 gap-4 sm:gap-6">
        <Bars title={`Modelos mais procurados, por ${by}`} rows={data.models} metric={metric} />
        <Bars title={`Faixa de preço, por ${by}`} rows={data.prices} metric={metric} />
        <Bars title={`Ano do carro, por ${by}`} rows={data.years} metric={metric} />
        <Bars title={`Cidade do carro, por ${by}`} rows={data.cities} metric={metric} />
      </div>

      <section className={`${card} p-4 sm:p-5`}>
        <h3 className={`text-sm font-semibold ${ink}`}>Respostas das enquetes</h3>
        <p className={`text-xs ${muted} mt-0.5`}>Os votos são atualizados a cada 30 minutos, por 14 dias.</p>
        {data.polls.length === 0 ? (
          <p className={`text-sm ${muted} mt-4`}>Nenhuma enquete enviada neste período.</p>
        ) : (
          <div className="mt-4 grid md:grid-cols-2 gap-x-8 gap-y-6">
            {data.polls.map((p) => {
              const total = p.options.reduce((s, o) => s + o.votes, 0);
              return (
                <div key={p.id}>
                  <p className={`text-sm font-medium ${ink}`}>{p.question}</p>
                  <p className={`text-xs ${muted}`}>
                    {new Date(p.createdAt).toLocaleDateString('pt-BR')} · {nf(p.voters)} {p.voters === 1 ? 'resposta' : 'respostas'}
                  </p>
                  <ul className="mt-2 space-y-2">
                    {p.options.map((o) => (
                      <li key={o.label}>
                        <div className="flex justify-between gap-3 text-sm">
                          <span className={`truncate ${ink}`}>{o.label}</span>
                          <span className={`tabular-nums shrink-0 ${ink}`}>{pct(o.votes, total)} <span className={muted}>({nf(o.votes)})</span></span>
                        </div>
                        <div className="h-2 mt-1">
                          {o.votes > 0 && <div className="h-full rounded-r bg-[#2a78d6] dark:bg-[#3987e5]" style={{ width: `${(o.votes / total) * 100}%` }} />}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {data.joinSources.length > 0 && (
        <p className={`text-sm ${muted}`}>
          Origem dos cliques no convite: {data.joinSources.map((s) => `${s.source} (${nf(s.n)})`).join(', ')}. Para separar, use o link de entrada com <code>?origem=story</code>, <code>?origem=bio</code> e assim por diante.
        </p>
      )}
    </div>
  );
}
