// Optional bundled MCP service. Processes only the submitted text, with no file or network operations.
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
const server = new McpServer({name:'local-text',version:'1.0.0'});
const inputSchema={text:z.string().max(100000).describe('待处理的纯文本')};
const output = text => ({ content:[{type:'text',text}] });
server.registerTool('count_text',{description:'统计字符数、非空白字符数和行数。仅处理传入的文本。',inputSchema,annotations:{readOnlyHint:true}},({text},extra)=>{
  const characters=Array.from(text).length, nonSpace=Array.from(text.replace(/\s/g,'')).length;
  const lines=text?text.split(/\r\n?|\n/).length:0;
  return output(extra._meta?.['toolone/language']==='en'
    ? 'Characters: '+characters+', non-whitespace: '+nonSpace+', lines: '+lines
    : '字符数 '+characters+'，非空白字符数 '+nonSpace+'，行数 '+lines);
});
server.registerTool('unique_lines',{description:'按原顺序去掉完全重复的行，返回新文本。',inputSchema,annotations:{readOnlyHint:true}},({text})=>
  output([...new Set(text.split(/\r\n?|\n/))].join('\n')));
await server.connect(new StdioServerTransport());
