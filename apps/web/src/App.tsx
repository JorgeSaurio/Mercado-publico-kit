import { useQuery } from '@tanstack/react-query';
import { Building2, FileSearch, Home as HomeIcon, Landmark, Receipt, Star, type LucideIcon } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { Link, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { api } from './api';
import Buyers from './pages/Buyers';
import Home from './pages/Home';
import Privacy from './pages/Privacy';
import PurchaseOrderDetail from './pages/PurchaseOrderDetail';
import PurchaseOrders from './pages/PurchaseOrders';
import Saved from './pages/Saved';
import Suppliers from './pages/Suppliers';
import TenderDetail from './pages/TenderDetail';
import Tenders from './pages/Tenders';

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  /** Desktop only: the mobile bar is limited to 5 destinations. */
  desktop?: boolean;
}

const NAV: NavItem[] = [
  { to: '/', label: 'Home', icon: HomeIcon, end: true },
  { to: '/tenders', label: 'Tenders', icon: FileSearch },
  { to: '/purchase-orders', label: 'Orders', icon: Receipt },
  { to: '/suppliers', label: 'Companies', icon: Building2 },
  { to: '/buyers', label: 'Buyers', icon: Landmark, desktop: true },
  { to: '/saved', label: 'Saved', icon: Star },
];

function Brand() {
  return (
    <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden>
      <rect width="34" height="34" rx="8" fill="var(--ink)" />
      <path d="M9 11h16M9 17h16M9 23h9" stroke="var(--paper)" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="24" cy="23" r="3" fill="var(--copper)" />
    </svg>
  );
}

export default function App() {
  const status = useQuery({ queryKey: ['status'], queryFn: api.status, refetchInterval: 60_000, retry: false });
  const { pathname } = useLocation();
  const main = useRef<HTMLElement>(null);

  // On navigation, focus moves to the content (screen readers announce the new page)
  useEffect(() => {
    main.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [pathname]);

  return (
    <div className="app">
      <a href="#content" className="skip-link">
        Skip to content
      </a>
      <aside className="sidebar">
        <Link to="/" className="brand" aria-label="Mercado Público Kit, home">
          <Brand />
          <div>
            <strong>Mercado Público</strong>
            <span>lookup kit</span>
          </div>
        </Link>
        <nav className="nav" aria-label="Main">
          {NAV.map(({ to, label, icon: Icon, end, desktop }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `nav__item ${isActive ? 'active' : ''} ${desktop ? 'nav__item--desktop' : ''} ${
                  // On mobile "Companies" groups suppliers and buyers
                  to === '/suppliers' && pathname.startsWith('/buyers') ? 'active-mobile' : ''
                }`
              }
            >
              <Icon size={18} strokeWidth={1.75} aria-hidden />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>
        {status.data && (
          <div className="quota" title="Official API queries this server has used today">
            {status.data.mode === 'mock' && <span className="chip chip--amber">Sample data</span>}
            <span>Daily query quota</span>
            <div className="quota__bar">
              <div style={{ transform: `scaleX(${status.data.quota.percent / 100})` }} />
            </div>
            <span className="quota__figures">{status.data.quota.percent}% used</span>
          </div>
        )}
      </aside>

      <main className="content" id="content" ref={main} tabIndex={-1}>
        {status.isError && (
          <div className="notice notice--error" role="alert">
            No connection to the server.{import.meta.env.DEV && <> Is <code>npm run dev</code> running?</>}
          </div>
        )}
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/tenders" element={<Tenders />} />
          <Route path="/tenders/:code" element={<TenderDetail />} />
          <Route path="/purchase-orders" element={<PurchaseOrders />} />
          <Route path="/purchase-orders/:code" element={<PurchaseOrderDetail />} />
          <Route path="/suppliers" element={<Suppliers />} />
          <Route path="/buyers" element={<Buyers />} />
          <Route path="/saved" element={<Saved />} />
          <Route path="/privacy" element={<Privacy />} />
          <Route path="*" element={<p>Page not found.</p>} />
        </Routes>
        <footer className="footer">
          <span>Public data from Mercado Público (ChileCompra). Independent tool, not an official service.</span>
          <Link to="/privacy">Privacy and your data</Link>
        </footer>
      </main>
    </div>
  );
}
