export class WorkspaceCache {
  private generations=new Map<string,number>()
  private values=new Map<string,{kind:string;generation:number;value:unknown}>()

  clear(kind?:string){
    if(!kind){
      this.generations.clear()
      this.values.clear()
      return
    }
    this.generations.set(kind,(this.generations.get(kind)??0)+1)
    for(const [key,entry] of this.values)if(entry.kind===kind)this.values.delete(key)
  }

  async get<T>(kind:string,key:string,load:()=>Promise<T>):Promise<T>{
    const generation=this.generations.get(kind)??0
    const composite=kind+'\0'+key
    const hit=this.values.get(composite)
    if(hit&&hit.generation===generation)return hit.value as T
    const value=await load()
    if((this.generations.get(kind)??0)===generation)this.values.set(composite,{kind,generation,value})
    return value
  }
}
