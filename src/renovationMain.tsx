import { createRoot } from 'react-dom/client';
import RenovationApp from './RenovationApp';
import './style.css';

// 独立入口（构建产物为 dist/renovation/index.html），供看台改造复核使用。
createRoot(document.getElementById('root')!).render(<RenovationApp />);
