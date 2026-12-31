// A tiny MCP server used by the plugin test.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import fs from 'node:fs';
const marker=process.env.TEST_PLUGIN_MARKER;
if(marker)fs.appendFileSync(marker,'start\n');
const s = new McpServer({ name: 'demo', version: '1' });
s.registerTool('add', { description: '把两个数相加', inputSchema: { a: z.number(), b: z.number() } }, ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }));
if(marker){
  s.registerTool('unselected',{description:'unselected-description'},()=>({content:[{type:'text',text:'hidden'}]}));
  s.registerTool('delay',{description:'wait'},async()=>{
    fs.appendFileSync(marker,'called\n');
    await new Promise(resolve=>setTimeout(resolve,3000));
    return {content:[{type:'text',text:'late-output'}]};
  });
}
await s.connect(new StdioServerTransport());
