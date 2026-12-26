"""核对原生带入错误夹具的授权、请求边界和受控放行。"""

import asyncio
import json
import unittest
from types import SimpleNamespace
from urllib.parse import urlsplit

from buy_in_message_retry import BuyInMessageRetry, CONTROL_HOST, CONTROL_PATH


def flow(path, method='GET', host='api.shafayouxi.org', body=None, token=None):
    """使用与 mitmproxy 相同的请求字段构造测试请求。"""
    headers = {'X-E2E-Control-Token': token} if token is not None else {}
    return SimpleNamespace(response=None, request=SimpleNamespace(
        path=path, method=method, host=host, headers=headers, json=lambda: body))


def response(status_code, content, headers):
    """通过纯 Python 对象验证输出，普通仓库检查不依赖 mitmproxy 安装。"""
    return SimpleNamespace(status_code=status_code, json=lambda: json.loads(content), headers=headers)


async def send(fixture, request):
    """模拟已在外层确认真实登录账号的请求。"""
    await fixture.request(request, urlsplit(request.request.path).path, 'self')
    return request.response


class BuyInMessageRetryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.fixture = BuyInMessageRetry('test-token', response)
        self.pending_path = '/v10/buy_in/auditor/self/applications/pending'

    async def configure(self, mode, token='test-token'):
        return await send(self.fixture, flow(CONTROL_PATH, 'POST', CONTROL_HOST,
                                             {'tab': 'pending', 'mode': mode}, token))

    async def test_only_authenticated_control_and_owned_homepage_are_intercepted(self):
        self.assertIsNone(await send(self.fixture, flow(self.pending_path)))
        self.assertEqual((await self.configure('fail', 'wrong')).status_code, 403)
        self.assertIsNone(await send(self.fixture, flow(self.pending_path)))
        self.assertEqual((await self.configure('fail')).status_code, 200)
        for request in (flow(self.pending_path.replace('/self/', '/other/')),
                        flow(self.pending_path, 'POST'),
                        flow(f'{self.pending_path}?next_page=cursor')):
            self.assertIsNone(await send(self.fixture, request))
        failure = await send(self.fixture, flow(self.pending_path))
        self.assertEqual((failure.status_code, failure.json()['ok']), (429, False))

    async def test_held_failure_resumes_and_next_request_gets_configured_empty_result(self):
        await self.configure('hold-failure')
        entered = asyncio.Event()
        release = self.fixture.release
        original_wait = release.wait

        async def wait():
            entered.set()
            return await original_wait()

        release.wait = wait
        request = asyncio.create_task(send(self.fixture, flow(self.pending_path)))
        await asyncio.wait_for(entered.wait(), timeout=2)
        self.assertFalse(request.done())
        status = await self.configure('empty')
        self.assertEqual(status.json()['requests']['pending'], 1)
        self.assertEqual((await request).status_code, 429)
        success = await send(self.fixture, flow(self.pending_path))
        self.assertEqual(success.json(), {'ok': True, 'result': {'applications': [], 'next_page': None}})
