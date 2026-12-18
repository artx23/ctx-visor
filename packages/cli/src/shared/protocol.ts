export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

export type PolicyAction = 'allow' | 'ask' | 'deny';

export interface PolicyRule {
  id: string;
  server?: string;
  tool?: string;
  argumentPattern?: string;
  action: PolicyAction;
  reason?: string;
}

export interface CustomRedactionPattern {
  id: string;
  label: string;
  pattern: string;
}

export interface PolicyConfig {
  version: 1;
  disabledTools: Record<string, string[]>;
  rules: PolicyRule[];
  customRedactionPatterns: CustomRedactionPattern[];
  approvalTimeoutMs: number;
}

export interface RedactionHit {
  ruleId: string;
  placeholder: string;
  count: number;
}

export type PolicyDecisionSource =
  | 'disabled_tool'
  | 'user_rule'
  | 'builtin_self_protection'
  | 'builtin_heuristic'
  | 'default_allow';

export interface PolicyDecision {
  action: PolicyAction;
  source: PolicyDecisionSource;
  ruleId?: string;
  reason: string;
}

export interface McpToolCallResult {
  content: Array<{
    type: 'text';
    text: string;
  }>;
  isError?: boolean;
}

export interface DaemonMeta {
  pid: number;
  host: '127.0.0.1';
  port: number;
  token: string;
  startedAt: string;
  version: string;
}
