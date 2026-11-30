/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/ai/followups', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'followups')) return c.html(<Forbidden user={user} module="followups" />, 403);
    return c.html(
      <Layout title="Follow-up Autopilot" user={user} active="followups" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
