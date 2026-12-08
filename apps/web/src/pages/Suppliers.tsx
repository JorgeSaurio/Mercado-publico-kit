import { useQuery } from '@tanstack/react-query';
import { formatRut, isValidRut } from '@mp/sdk';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { CompanySelector, ErrorBox, Loading } from '../components';

export default function Suppliers() {
  const [sp, setSp] = useSearchParams();
  const rut = sp.get('rut') ?? '';
  const [text, setText] = useState(rut);
  const [localError, setLocalError] = useState('');

  const q = useQuery({ queryKey: ['supplier', rut], queryFn: () => api.supplier(rut), enabled: !!rut });

  return (
    <section>
      <header className="page-header">
        <h1>Companies</h1>
        <p>With a company's RUT you get its supplier code and see what the government has bought from it.</p>
      </header>
      <CompanySelector />

      <form
        className="filters"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!isValidRut(text)) {
            setLocalError('The RUT is not valid. Check the verification digit.');
            return;
          }
          setLocalError('');
          const formatted = formatRut(text);
          setText(formatted);
          setSp({ rut: formatted });
        }}
      >
        <label className="field field--wide">
          <span>Supplier RUT</span>
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={() => text && isValidRut(text) && setText(formatRut(text))}
            placeholder="76.543.210-3"
            autoComplete="off"
            inputMode="text"
            aria-invalid={!!localError}
            aria-describedby={localError ? 'rut-error' : 'rut-help'}
          />
          {localError ? (
            <span className="field__error" id="rut-error">
              {localError}
            </span>
          ) : (
            <span className="field__help" id="rut-help">
              With or without dots and dash.
            </span>
          )}
        </label>
        <div className="filters__actions">
          <button className="btn btn--primary">Search</button>
        </div>
      </form>

      {q.isFetching && <Loading text="Looking up supplier…" />}
      {q.isError && <ErrorBox error={q.error} />}
      {q.data && (
        <div className="panel result">
          <h2>{q.data.NombreEmpresa}</h2>
          <p className="meta">
            RUT <span className="code">{rut}</span> · Supplier code <span className="code">{q.data.CodigoEmpresa}</span>
          </p>
          <div className="actions">
            <Link className="btn btn--primary" to={`/purchase-orders?supplier=${q.data.CodigoEmpresa}`}>
              Today's purchase orders
            </Link>
            <Link className="btn" to={`/tenders?status=todos&supplier=${q.data.CodigoEmpresa}`}>
              Today's tenders
            </Link>
          </div>
          <p className="muted">You can change the date from each list's filters.</p>
        </div>
      )}
    </section>
  );
}
