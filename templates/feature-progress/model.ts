import {defineNote} from '@realiz3r/worka-runtime';
import {projectTracker} from './projection';

export const note=defineNote({
  resources: [{ name: 'extension.official-feature-tracker.summary', input: {} }],
  records: ['all','archived'].map(filter=>({query:'pagedView',input:{filter},items:'/features',next:'/next',id:'/id',route:{path:'/features/:featureId',param:'featureId'},label:'/title',links:[{noteId:'/execution/noteId',recordId:'/execution/delegationId'}],identities:[{namespace:'feature',value:'/id'}]})),

  update:{dataVersion:'feature-progress@2',checks:[{
    name:'关键能力与稳定身份',run(){
      const view=projectTracker({features:[{id:'retained-id',title:'Existing',links:[],archived:true}],context:{},serverUrl:''},[]);
      return view.features[0]?.id==='retained-id'&&view.features[0]?.archived===true&&view.archivedCount===1;
    },
  }]},
});
