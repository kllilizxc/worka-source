import {useUi} from '@realiz3r/worka-react';
import {ui} from './messages';
import {Link, type RouteObject} from 'react-router';
import {FeatureLayout} from './view-expanded';

function NotFound() {useUi(ui);return <p role="alert">{ui("页面不存在，请返回功能进展首页。")} <Link to="..">{ui('返回首页')}</Link></p>;}

export const routes = [{element: <FeatureLayout />, children: [
  {index: true, element: null},
  {path: 'features/:featureId', element: null},
  {path: 'new', element: null},
  {path: '*', element: <NotFound />},
]}] satisfies RouteObject[];
