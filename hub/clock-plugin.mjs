// Opt-in offline clock. No filesystem, network, or access to the host panel.
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';

const server=new McpServer({name:'local-clock',version:'1.0.0'});
const zone=z.string().min(1).max(100).describe('IANA 时区，例如 Asia/Shanghai');
server.registerTool('current_time',{
  description:'读取主机当前时间，或把带时区的 ISO 时间转换到目标时区。无需联网。',
  inputSchema:{timeZone:zone.optional(),instant:z.string().max(50).optional().describe('含 Z 或 UTC 偏移的 ISO 8601 时间')},
  annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
},({timeZone,instant},extra)=>{
  const english = extra._meta?.['toolone/language'] === 'en';
  try{
    if(instant&&!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(instant))throw Error();
    const when=instant?new Date(instant):new Date();
    const fmt=new Intl.DateTimeFormat(english ? 'en-US' : 'zh-CN',{timeZone,dateStyle:'full',timeStyle:'long',hourCycle:'h23'});
    return {content:[{type:'text',text:fmt.resolvedOptions().timeZone+' · '+fmt.format(when)+' · UTC '+when.toISOString()}]};
  }catch{return {isError:true,content:[{type:'text',text:english ? 'Check the time zone and ISO timestamp.' : '请检查时区名称和 ISO 时间格式。'}]}}
});
await server.connect(new StdioServerTransport());
