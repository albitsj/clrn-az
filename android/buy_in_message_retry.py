"""在独享 Android 代理内隔离登录账号的带入通知读取请求。"""

import asyncio
import json
from urllib.parse import parse_qs, urlsplit

CONTROL_HOST = 'test-mitmproxy.invalid'
CONTROL_PATH = '/android/buy-in-message-retry'
MODES = ('off', 'fail', 'hold-failure', 'empty', 'processed')
APPLICANT = '带入验收玩家'


def applications(mode):
    """复用带入列表的应用接口结构，保持夹具为只读单条历史申请。"""
    if mode == 'empty':
        return []
    return [{'application_id': 'buy-in-retry-android-1', 'status': 'approve', 'amount': 100,
             'user_id': 'buy-in-retry-android-player', 'nickname': APPLICANT,
             'created_at': '2026-09-01T00:00:00Z', 'auditor_id': 'buy-in-retry-android-auditor',
             'building_name': '带入验收俱乐部', 'room_name': '带入验收牌局'}]


class BuyInMessageRetry:
    """按真实请求的标签及登录账号限定模拟响应，日志只返回固定标签和计数。"""

    def __init__(self, control_token, make_response):
        self.control_token = control_token
        self.make_response = make_response
        self.modes = {'pending': 'off', 'processed': 'off'}
        self.requests = {'pending': 0, 'processed': 0}
        self.release = asyncio.Event()

    def send(self, flow, status, body):
        """由调用侧的 HTTP 适配器将夹具结果写入当前流。"""
        flow.response = self.make_response(status, json.dumps(body).encode(), {'Content-Type': 'application/json'})

    def control(self, flow):
        """仅在已有认证控制通道接受固定模式；切换模式会放行等待中的故障响应。"""
        if flow.request.headers.get('X-E2E-Control-Token') != self.control_token:
            self.send(flow, 403, {})
            return
        if flow.request.method == 'POST' and not self.configure(flow):
            self.send(flow, 400, {})
            return
        self.send(flow, 200, {'requests': self.requests})

    def configure(self, flow):
        """解析控制开关并释放正在等待的失败响应。"""
        try:
            data = flow.request.json()
            tab, mode = data['tab'], data['mode']
        except (TypeError, KeyError, ValueError):
            return False
        if not isinstance(tab, str) or tab not in self.modes or mode not in MODES:
            return False
        self.modes[tab] = mode
        if mode == 'hold-failure':
            self.release.clear()
        else:
            self.release.set()
        return True

    async def request(self, flow, path, user_id):
        """只处理当前会话的首页 GET，其余请求仍走原代理规则。"""
        if flow.request.host == CONTROL_HOST and path == CONTROL_PATH:
            self.control(flow)
            return
        if not user_id or flow.request.method != 'GET':
            return
        prefix = f'/v10/buy_in/auditor/{user_id}/applications/'
        tab = path.removeprefix(prefix)
        mode = self.modes.get(tab, 'off')
        if mode != 'off' and 'next_page' not in parse_qs(urlsplit(flow.request.path).query, keep_blank_values=True):
            await self.respond(flow, tab, mode)

    async def respond(self, flow, tab, mode):
        """暂停指定重试，供原生 UI 验证加载反馈和防重复；超时也返回失败。"""
        self.requests[tab] += 1
        if mode == 'hold-failure':
            try:
                await asyncio.wait_for(self.release.wait(), timeout=25)
            except TimeoutError:
                pass
        if mode in ('fail', 'hold-failure'):
            # 429 是临时请求失败，不触发 BaseApi 对 5xx 的内部切线重发。
            self.send(flow, 429, {'ok': False, 'error': 'buy_in_unavailable'})
            return
        self.send(flow, 200, {'ok': True, 'result': {'applications': applications(mode), 'next_page': None}})
