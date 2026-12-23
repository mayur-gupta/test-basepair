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
import './styles.css';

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

function App() {
  return (
    <BrowserRouter>
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true" />
          Pipeline Runner
        </Link>
        <nav className="nav" aria-label="Main">
          <NavLink to="/" end>
            Pipelines
          </NavLink>
          <NavLink to="/history">Run history</NavLink>
          <NavLink to="/secrets">Secrets</NavLink>
        </nav>
        <ConnectionStatus />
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
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
