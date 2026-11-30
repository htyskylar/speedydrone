/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/crm', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'crm')) return c.html(<Forbidden user={user} module="crm" />, 403);
    return c.html(
      <Layout title="CRM & Work Boards" user={user} active="crm" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
