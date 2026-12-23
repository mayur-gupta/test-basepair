import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/jetbrains-mono';
import './styles.css';
import { type ThemeChoice, useTheme } from './theme.ts';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, NavLink, Route, Routes } from 'react-router';
import { Empty } from './components.tsx';
import { useConnection } from './live.ts';
import { HistoryPage } from './pages/HistoryPage.tsx';
import { EditPipelinePage, NewPipelinePage } from './pages/NewPipelinePage.tsx';
import { PipelinePage } from './pages/PipelinePage.tsx';
import { PipelinesPage } from './pages/PipelinesPage.tsx';
import { RunPage } from './pages/RunPage.tsx';
import { SecretsPage } from './pages/SecretsPage.tsx';

/** The product's mark: three tasks, two of them feeding the third. */
function Mark() {
  return (
    <svg className="brand-mark" viewBox="0 0 28 28" aria-hidden="true">
      <path d="M8 8h4.5a4 4 0 0 1 4 4v0a2 2 0 0 0 2 2H21M8 20h4.5a4 4 0 0 0 4-4v0a2 2 0 0 1 2-2H21" />
      <circle cx="6.5" cy="8" r="3" />
      <circle cx="6.5" cy="20" r="3" />
      <circle className="brand-mark-end" cx="21.5" cy="14" r="3.5" />
    </svg>
  );
}

const ICONS = {
  pipelines: 'M4 6h5a3 3 0 0 1 3 3v2a3 3 0 0 0 3 3h5M4 18h5a3 3 0 0 0 3-3',
  history: 'M12 7v5l3 2M4.5 12a7.5 7.5 0 1 0 2.4-5.5M4 4v3.5h3.5',
  secrets: 'M14.5 9.5a4 4 0 1 0-3.6 4L8 16.5V19h2.5v-2H13v-2.5l1.4-1.4a4 4 0 0 0 .1-3.6ZM16.5 7.6h.01',
};

function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

function ConnectionStatus() {
  const { connected, generation } = useConnection();
  if (connected) {
    return (
      <span className="conn conn-live" title="Updates arrive automatically">
        <span className="conn-dot" /> Live
      </span>
    );
  }
  return (
    <span className="conn conn-down" role="status">
      <span className="conn-dot" /> {generation === 0 ? 'Connecting…' : 'Connection lost. Reconnecting…'}
    </span>
  );
}

const THEMES: Array<[ThemeChoice, string]> = [
  ['auto', 'Auto'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

function ThemeSwitch() {
  const [choice, setChoice] = useTheme();
  return (
    <div className="segmented" role="group" aria-label="Colour theme">
      {THEMES.map(([value, label]) => (
        <button key={value} type="button" aria-pressed={choice === value} onClick={() => setChoice(value)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function App() {
  return (
    <BrowserRouter>
      <div className="shell">
        <header className="sidebar">
          <Link to="/" className="brand">
            <Mark />
            <span>Pipeline Runner</span>
          </Link>
          <nav className="nav" aria-label="Main">
            <NavLink to="/" end>
              <Icon name="pipelines" /> Pipelines
            </NavLink>
            <NavLink to="/history">
              <Icon name="history" /> Run history
            </NavLink>
            <NavLink to="/secrets">
              <Icon name="secrets" /> Secrets
            </NavLink>
          </nav>
          <div className="sidebar-foot">
            <ConnectionStatus />
            <ThemeSwitch />
          </div>
        </header>
        <main className="page">
          <Routes>
            <Route path="/" element={<PipelinesPage />} />
            <Route path="/new" element={<NewPipelinePage />} />
            <Route path="/history" element={<HistoryPage />} />
            <Route path="/secrets" element={<SecretsPage />} />
            <Route path="/pipelines/:id" element={<PipelinePage />} />
            <Route path="/pipelines/:id/edit" element={<EditPipelinePage />} />
            <Route path="/runs/:id" element={<RunPage />} />
            <Route
              path="*"
              element={
                <Empty title="Page not found">
                  <Link to="/">Back to pipelines</Link>
                </Empty>
              }
            />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
