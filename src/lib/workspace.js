const values=new Map(),files=new Map();
let actor;
export const workspace={
  auth:{async getUser(){return actor;}},
  kv:{async get(key){return structuredClone(values.get(key));},async set(key,value){values.set(key,structuredClone(value));}},
  fs:{async read(path){if(!files.has(path))throw Error('File not found');return files.get(path);},
    async write(path,value){files.set(path,value instanceof Blob?value:new Blob([value]));},
    async delete(path){files.delete(path);for(const key of files.keys())if(key.startsWith(path+'/'))files.delete(key);}}
};
export function initialize(identity,b,blobs){
  actor={username:identity.displayName,uuid:identity.owner};
  values.set('exp:settings:v1',{...b?.settings,onboarded:true,sampleData:false,autoOcr:false});
  if(b)values.set('exp:categories:v1',b.categories);
  values.set('exp:months:v1',Object.keys(b?.expenses||{}));
  for(const [k,rows] of Object.entries(b?.expenses||{}))files.set('expenses-data/exp-'+k+'.json',new Blob([JSON.stringify(rows)]));
  for(const key of ['reports','statements'])files.set('expenses-data/'+key+'.json',new Blob([JSON.stringify(b?.[key]||[])]));
  for(const [path,blob] of blobs)files.set(path,blob);
}
