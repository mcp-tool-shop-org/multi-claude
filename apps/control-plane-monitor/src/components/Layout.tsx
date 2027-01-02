import { NavLink, Outlet } from 'react-router-dom';
import { useAutoRefreshControl } from '../hooks/useApi';

const navItems = [
  { to: '/', label: 'Overview' },
  { to: '/queue', label: 'Queue' },
  { to: '/lanes', label: 'Lanes' },
  { to: '/activity', label: 'Activity' },
];

export function Layout() {
  const { paused, togglePaused, refreshNow } = useAutoRefreshControl();

  return (
    <div className="min-h-screen flex flex-col">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <header className="border-b border-surface-600 px-4 py-3 flex flex-wrap items-center gap-x-6 gap-y-2">
        <h1 className="text-sm font-semibold text-gray-200 tracking-wide uppercase">
          Control Plane Monitor
        </h1>
        <nav aria-label="Primary navigation" className="flex flex-wrap gap-1">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) =>
                `px-3 py-1.5 min-h-[24px] inline-flex items-center rounded text-xs font-medium transition-colors ${
                  isActive
                    ? 'bg-surface-700 text-gray-100'
                    : 'text-muted hover:text-gray-100 hover:bg-surface-800'
                }`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-muted">
          <button
            type="button"
            onClick={togglePaused}
            aria-pressed={paused}
            className="btn-outline target-min text-xs"
          >
            {paused ? 'Resume updates' : 'Pause updates'}
          </button>
          <button
            type="button"
            onClick={refreshNow}
            className="btn-outline target-min text-xs"
          >
            Refresh
          </button>
          <span role="status" aria-live="polite" className="sr-only">
            {paused ? 'Automatic updates paused' : 'Automatic updates active'}
          </span>
          <span>read-only</span>
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className="flex-1 p-4 overflow-auto focus:outline-none">
        <Outlet />
      </main>
    </div>
  );
}
