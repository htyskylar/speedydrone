/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/tasks', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'tasks')) return c.html(<Forbidden user={user} module="tasks" />, 403);
    return c.html(
      <Layout title="Tasks & Projects" user={user} active="tasks" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
