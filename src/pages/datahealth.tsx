/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/data-health', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'data_health')) return c.html(<Forbidden user={user} module="data_health" />, 403);
    return c.html(
      <Layout title="Data Health" user={user} active="data_health" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
