import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { CompanySelector, Empty, ErrorBox, Pagination, ResultsMeta, Skeleton } from '../components';

const PER_PAGE = 30;

export default function Buyers() {
  const [sp, setSp] = useSearchParams();
  const q = sp.get('q') ?? '';
  const page = Math.max(1, Number(sp.get('page')) || 1);
  const [text, setText] = useState(q);

  // Search as you type, with a short debounce
  useEffect(() => {
    const t = setTimeout(() => {
      if (text !== q) setSp(text ? { q: text } : {});
    }, 300);
    return () => clearTimeout(t);
  }, [text, q, setSp]);

  const query = useQuery({
    queryKey: ['buyers', q, page],
    queryFn: () => api.buyers({ q, page, perPage: PER_PAGE }),
    placeholderData: keepPreviousData,
  });

  return (
    <section>
      <header className="page-header">
        <h1>Companies</h1>
        <p>Find a government body and see what it is tendering or buying today.</p>
      </header>
      <CompanySelector />

      <div className="filters">
        <label className="field field--wide">
          <span>Search government body</span>
          <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. municipalidad de temuco" />
        </label>
      </div>

      {query.isPending && <Skeleton text="Loading government bodies…" />}
      {query.isError && <ErrorBox error={query.error} retry={() => query.refetch()} />}
      {query.data && (
        <>
          <ResultsMeta {...query.data.meta} total={query.data.total} />
          {query.data.items.length === 0 ? (
            <Empty>No matches.</Empty>
          ) : (
            <div className="panel">
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Government body</th>
                      <th>See today</th>
                    </tr>
                  </thead>
                  <tbody>
                    {query.data.items.map((c) => (
                      <tr key={c.CodigoEmpresa}>
                        <td>
                          <code className="code">{c.CodigoEmpresa}</code>
                        </td>
                        <td>{c.NombreEmpresa}</td>
                        <td className="links">
                          <Link to={`/tenders?status=todos&buyer=${c.CodigoEmpresa}`}>Tenders</Link>
                          <Link to={`/purchase-orders?buyer=${c.CodigoEmpresa}`}>Orders</Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <Pagination total={query.data.total} page={page} perPage={PER_PAGE} />
        </>
      )}
    </section>
  );
}
