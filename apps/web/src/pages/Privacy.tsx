import { ClearLocalData } from '../components';

// Details of whoever operates this installation. Configured in .env (VITE_CONTROLLER_*, VITE_PRIVACY_CONTACT, VITE_AI_PROVIDER_NAME).
const env = import.meta.env;
const CONTROLLER = env.VITE_CONTROLLER_NAME || '';
const RUT = env.VITE_CONTROLLER_RUT || '';
const CONTACT = env.VITE_PRIVACY_CONTACT || '';
const AI_PROVIDER = env.VITE_AI_PROVIDER_NAME || '';

function Pending({ field }: { field: string }) {
  return <mark className="pending">[{field}: set in .env]</mark>;
}

function Contact() {
  if (!CONTACT) return <Pending field="VITE_PRIVACY_CONTACT" />;
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(CONTACT);
  return isEmail ? <a href={`mailto:${CONTACT}`}>{CONTACT}</a> : <span>{CONTACT}</span>;
}

export default function Privacy() {
  return (
    <article className="legal">
      <header className="page-header">
        <p className="eyebrow">Chilean Law 21.719 · Personal data protection</p>
        <h1>Privacy and your data</h1>
        <p>What data this tool uses, why, and how to exercise your rights.</p>
      </header>

      <section className="panel">
        <h2>In short</h2>
        <ul>
          <li>No accounts or sign-up: we don't ask for your name, email or RUT.</li>
          <li>Your saved items stay on this device only and you can delete them at any time.</li>
          <li>We don't use tracking cookies, advertising or third-party analytics.</li>
          <li>Fonts and files are served from our own server: your browser doesn't connect to other sites.</li>
        </ul>
      </section>

      <h2 className="section__title">Data controller</h2>
      <p>
        {CONTROLLER || <Pending field="VITE_CONTROLLER_NAME" />}
        {RUT ? (
          `, RUT ${RUT}`
        ) : (
          <>
            , RUT <Pending field="VITE_CONTROLLER_RUT" />
          </>
        )}
        . Privacy contact: <Contact />.
      </p>

      <h2 className="section__title">What data is processed</h2>
      <dl className="legal-list">
        <dt>Public data from Mercado Público</dt>
        <dd>
          Tenders, purchase orders, government bodies and suppliers published by ChileCompra. Before storing or displaying them we
          remove personal contact details (names, RUTs, positions, emails and phone numbers of officials and supplier contacts): the
          tool doesn't need them. Some suppliers are natural persons; their name and RUT may appear because they are part of the
          public procurement record.
        </dd>
        <dt>Searches by RUT</dt>
        <dd>
          Sent to the official API to get the supplier record. The result is kept only in server memory for up to 24 hours to avoid
          repeating the query. It is not stored on your device, in the database or in server logs (the RUT is masked).
        </dd>
        <dt>History on the server</dt>
        <dd>
          The server keeps a copy of the tenders, purchase orders and government bodies queried, for analysis and to answer when
          Mercado Público is unavailable. It is stored without the contact details listed above and without supplier RUTs or
          addresses, and it is deleted automatically after the configured retention period (by default, two years since its last
          update).
        </dd>
        <dt>AI analysis (if enabled on the server)</dt>
        <dd>
          Only when you tap «Analyze tender», the server sends the public data of that tender (name, description, buyer, dates,
          conditions and items) to {AI_PROVIDER || 'the AI model provider configured by the operator'}, which acts as data
          processor. This may involve an international data transfer. No contact details, personal RUTs, awarded suppliers or
          anything about you are sent; emails, phone numbers and RUTs found inside the texts are replaced before sending. The
          result is kept in the server cache for up to 7 days.
        </dd>
        <dt>IP address</dt>
        <dd>
          Used only in memory (never written to disk) to limit the number of queries and protect the service against abuse. It is
          discarded within one hour at most and is not linked to any identity.
        </dd>
        <dt>Saved items</dt>
        <dd>Stored in your browser or in the app (local storage). Never sent to the server.</dd>
        <dt>Offline use</dt>
        <dd>The latest tender and order responses are kept on your device for up to 24 hours so the app works without internet.</dd>
      </dl>

      <h2 className="section__title">Purpose and legal basis</h2>
      <p>
        The processing aims to make public procurement information easier to access, especially for micro, small and medium-sized
        businesses. It is based on the data coming from a publicly accessible source and on the legitimate interest of running a
        secure service, always limited to what is necessary (purpose, proportionality and minimization principles).
      </p>

      <h2 className="section__title">Your rights</h2>
      <p>
        You can exercise your rights of access, rectification, erasure, objection, portability and blocking by writing to{' '}
        <Contact />. We will answer within the time limits set by law. If the data comes from Mercado Público, the correction at
        the source must also be requested from ChileCompra. If you are not satisfied, you can file a complaint with the Personal
        Data Protection Agency (Agencia de Protección de Datos Personales).
      </p>

      <h2 className="section__title">Security and incidents</h2>
      <p>
        The server uses encrypted connections, security headers and usage limits. If a security breach affecting personal data
        occurs, we will report it to the Agency and, where applicable, to the affected people.
      </p>

      <section className="panel" aria-labelledby="clear-title">
        <h2 id="clear-title">Clear data on this device</h2>
        <p>Deletes your saved items and the responses kept for offline use. It doesn't affect other devices.</p>
        <ClearLocalData />
      </section>
    </article>
  );
}
