import { createApp } from 'vue'
import App from './App.vue'
import './styles.css'
// 视觉层叠加在基础样式之后：只改外观（扁平分区、等宽元信息、IDE 状态栏），不改交互。
import './ide-theme.css'
// 豆包视觉层最后加载：它要在 IDE 皮肤之上决定外壳、会话流与输入卡的最终观感。
import './theme-doubao.css'

createApp(App).mount('#app')

