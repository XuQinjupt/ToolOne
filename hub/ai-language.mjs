import { AsyncLocalStorage } from 'node:async_hooks';

// Pin language per request, including nested batch steps. Panel code outside a
// request keeps its Chinese labels. Only localize ToolOne-owned strings.
const language = new AsyncLocalStorage();
export const currentLanguage = () => language.getStore();
export const withLanguage = (code, fn) => language.run(code, fn);
export const ai = (zh, en) => currentLanguage() === 'en' ? en : zh;
