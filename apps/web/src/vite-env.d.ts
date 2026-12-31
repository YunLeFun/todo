/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_VERSION?: string
  readonly VITE_APP_COMMIT_SHA?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

declare const __TODO_WEB_VERSION__: string
declare const __TODO_WEB_COMMIT_SHA__: string
