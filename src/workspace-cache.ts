export class WorkspaceCache {
  private groups=new Map<string,Map<string,Promise<unknown>>>()

  clear(kind?:string){
    if(kind===undefined)this.groups.clear()
    else this.groups.delete(kind)
  }

  async get<T>(kind:string,key:string,load:()=>Promise<T>):Promise<T>{
    // 共享进行中的读取。失效后接管新一代；再次变化时明确失败，不无限重放 IO。
    for(const retry of [false,true]){
      let group=this.groups.get(kind)
      if(!group)this.groups.set(kind,group=new Map())
      let pending=group.get(key)
      if(!pending)group.set(key,pending=load())
      try{
        const value=await pending
        if(this.groups.get(kind)===group)return value as T
      }catch(error){
        if(group.get(key)===pending)group.delete(key)
        throw error
      }
      if(retry)break
    }
    throw Error('工作区在重新读取时再次变化，请稍后重试。')
  }
}
