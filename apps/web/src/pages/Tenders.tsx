import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { TENDER_STATUSES, TENDER_STATUS_LABELS, todayInChile } from '@mp/sdk';
import { SlidersHorizontal, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Deadline, Empty, ErrorBox, FavoriteButton, Pagination, ResultsMeta, Skeleton, Status, useUrlFilters } from '../components';
import { date } from '../format';

const PER_PAGE = 25;
const DEFAULTS = { status: 'activas', date: '', buyer: '', supplier: '', q: '', sort: 'closing_asc' };

export default function Tenders() {
  const { values: f, page, apply, active } = useUrlFilters(DEFAULTS);
  const [showFilters, setShowFilters] = useState(false);

  const query = useQuery({
    queryKey: ['tenders', f, page],
    queryFn: () => api.tenders({ ...f, page, perPage: PER_PAGE }),
    placeholderData: keepPreviousData,
  });

  return (
    <section>
      <header className="page-header">
        <h1>Tenders</h1>
        <p>Processes published by government bodies. By default, the open ones that close first.</p>
      </header>

      <form
        className="filters"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          apply(Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<string, string>);
          setShowFilters(false);
        }}
      >
        <label className="field field--wide">
          <span>Search</span>
          <input name="q" type="search" defaultValue={f.q} placeholder="Name or code, e.g. computadores" key={`q-${f.q}`} enterKeyHint="search" />
        </label>
        <div className={`filters__extra ${showFilters ? 'open' : ''}`} id="tender-filters">
          <label className="field">
            <span>Status</span>
            <select name="status" defaultValue={f.status} key={`s-${f.status}`}>
              {TENDER_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {TENDER_STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Date</span>
            <input name="date" type="date" max={todayInChile()} defaultValue={f.date} key={`d-${f.date}`} />
          </label>
          <label className="field">
            <span>Buyer code</span>
            <input name="buyer" inputMode="numeric" pattern="\d*" defaultValue={f.buyer} placeholder="e.g. 6945" key={`b-${f.buyer}`} />
          </label>
          <label className="field">
            <span>Sort</span>
            <select name="sort" defaultValue={f.sort} key={`o-${f.sort}`}>
              <option value="closing_asc">Closing soonest</option>
              <option value="closing_desc">Closing latest</option>
              <option value="name">Name A–Z</option>
            </select>
          </label>
        </div>
        <input type="hidden" name="supplier" value={f.supplier} />
        <div className="filters__actions">
          <button
            className="btn filters__toggle"
            type="button"
            aria-expanded={showFilters}
            aria-controls="tender-filters"
            onClick={() => setShowFilters((v) => !v)}
          >
            <SlidersHorizontal size={16} aria-hidden /> Filters {active > 0 && <span className="counter">{active}</span>}
          </button>
          <button className="btn btn--primary" type="submit">
            Search
          </button>
          {active > 0 && (
            <button className="btn btn--text" type="button" onClick={() => apply(DEFAULTS)}>
              Clear
            </button>
          )}
        </div>
      </form>

      {f.supplier && (
        <p className="active-filter">
          Supplier <code className="code">{f.supplier}</code>
          <button className="btn btn--text btn--icon" aria-label="Remove supplier filter" onClick={() => apply({ supplier: '' })}>
            <X size={16} aria-hidden />
          </button>
        </p>
      )}

      {query.isPending && <Skeleton text="Querying Mercado Público…" />}
      {query.isError && <ErrorBox error={query.error} retry={() => query.refetch()} />}
      {query.data && (
        <>
          <ResultsMeta {...query.data.meta} total={query.data.total} />
          {query.data.items.length === 0 ? (
            <Empty>No tenders match these filters. Try another date or status.</Empty>
          ) : (
            <ul className={`ledger ${query.isPlaceholderData ? 'ledger--loading' : ''}`} aria-busy={query.isPlaceholderData}>
              {query.data.items.map((t) => (
                <li className="row" key={t.CodigoExterno}>
                  <Link to={`/tenders/${encodeURIComponent(t.CodigoExterno)}`} className="row__link">
                    <Deadline closing={t.FechaCierre} open={t.CodigoEstado === 5} />
                    <div className="row__body">
                      <div className="row__line">
                        <code className="code">{t.CodigoExterno}</code>
                        <Status name={t.statusName} />
                      </div>
                      <h3>{t.Nombre}</h3>
                      <small>Closes {date(t.FechaCierre)}</small>
                    </div>
                  </Link>
                  <div className="row__action">
                    <FavoriteButton type="tender" code={t.CodigoExterno} name={t.Nombre} extra={t.FechaCierre ?? undefined} />
                  </div>
                </li>
              ))}
            </ul>
          )}
          <Pagination total={query.data.total} page={page} perPage={PER_PAGE} />
        </>
      )}
    </section>
  );
}
