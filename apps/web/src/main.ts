import { createPinia } from 'pinia'
import { createApp } from 'vue'
import { getTodoConfig, loadRuntimeConfig } from './config/env'
import { capturePendingInviteFromWindow } from './features/shared/pending-invite'
import 'virtual:uno.css'
import './styles/main.css'

async function bootstrap() {
  await loadRuntimeConfig()
  capturePendingInviteFromWindow(getTodoConfig())
  const [{ default: App }, { router }] = await Promise.all([
    import('./App.vue'),
    import('./router'),
  ])

  const app = createApp(App)
  app.use(createPinia())
  app.use(router)
  app.mount('#app')
}

void bootstrap()
