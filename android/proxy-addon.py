"""只在专用模拟器的 Python 代理内生成必要业务响应，不改变 APK 或绕过应用初始化。"""

import asyncio
import importlib.util
import json
import os
import re
import sys
from functools import partial
from pathlib import Path
from urllib.parse import urlsplit
from mitmproxy import ctx, http
from presentation import AccountPresentation
from club_search_fixture import ClubSearchFixture
from buy_in_message_retry import BuyInMessageRetry
from username_lookup import username_lookup_response
from game_session import GameSession
from launch_network import LaunchNetwork
from network_selection import NetworkSelection
from selection_faults import SelectionFaults, SCENES as NETWORK_SCENES
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'e2e/mitmproxy'))
from response_overrides import is_staging
from visual_fixtures import VisualFixtures


class AndroidVisualProxy:
    def __init__(self):
        scene = os.environ.get('ANDROID_SCENE', 'pages')
        if scene not in ('pages', 'records', 'texas-holdem', 'zhajinhua', 'matching', 'slot', 'skeleton', 'invitable',
                         *NETWORK_SCENES):
            raise ValueError('Unknown Android scene')
        self.fixtures = VisualFixtures('game' if scene in ('texas-holdem', 'zhajinhua') else
                                       'records' if scene == 'records' else 'pages')
        self.launch = LaunchNetwork()
        self.network_selection = NetworkSelection()
        self.selection_faults = SelectionFaults(scene)
        self.presentation = AccountPresentation()
        self.club_search_fixture = ClubSearchFixture()
        self.buy_in_message_retry = BuyInMessageRetry(os.environ['MITMPROXY_CONTROL_TOKEN'], http.Response.make)
        self.records = None
        self.game = None
        self.game_session = None
        self.matching = scene == 'matching'
        self.matching_paths = {'/v1/hall_matching/join', '/v1/hall_matching/quit',
                               '/v1/hall_matching/keep_waiting'}
        self.slot = scene == 'slot'
        self.slot_currency = 'coin'
        self.slot_no_energy = False
        self.slot_spins = 0
        self.skeleton = scene == 'skeleton'
        self.skeleton_hold = False
        self.skeleton_release = asyncio.Event()
        self.skeleton_loaded = 0
        self.skeleton_clubs = [{'id': f'00000000-0000-4000-8000-00000000010{index}',
                                'club_no': 100 + index, 'name': f'TestClub{index}',
                                'owner_id': 'visual-owner', 'member_count': 5,
                                'created_at': '2026-01-01T00:00:00Z', 'admin_ids': [],
                                'game_type': 'texas_holdem'} for index in (1, 2)]
        self.invitable = scene == 'invitable'
        directory = Path(__file__).resolve().parents[1] / 'visual/cases/club/mitmproxy'
        spec = importlib.util.spec_from_file_location('native_club_room_addon', directory / 'addon.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.club_rooms = module.ClubRoomVisualProxy()
        self.club_rooms_active = False
        self.auto_rebuy_hold = False
        self.auto_rebuy_requested = False
        self.auto_rebuy_release = asyncio.Event()
        self.auto_rebuy_release.set()
        game_type = scene
        if game_type in ('texas-holdem', 'zhajinhua'):
            directory = Path(__file__).resolve().parents[1] / 'visual/cases' / game_type / 'mitmproxy'
            sys.path.insert(0, str(directory))
            spec = importlib.util.spec_from_file_location('native_game_addon', directory / 'addon.py')
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            self.game = module.TexasVisualProxy() if game_type == 'texas-holdem' else module.ZhajinhuaVisualProxy()
            self.game.scenario = 'visual-stable'
            self.game_session = GameSession('texas_holdem' if game_type == 'texas-holdem' else 'zhajinhua')
        if scene == 'records':
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'visual/cases/game-record/mitmproxy'))
            from addon import GameRecordProxy
            self.records = GameRecordProxy()
            self.records.scenario = 'visual-stable'

    def response(self, flow):
        self.selection_faults.response(flow)
        self.network_selection.observe(flow)
        if (not flow.response or flow.response.status_code != 200
                or (flow.request.host != 'api.shafayouxi.org'
                    and not flow.request.host.endswith('.api.staging.laiwan.shafayouxi.com'))):
            return
        if self.game:
            self.game_session.response(flow)
            self.game.response(flow)
        try:
            body = flow.response.json()
        except ValueError:
            return
        path = urlsplit(flow.request.path).path
        normalized = self.presentation.normalize(path, flow.request.method, body)
        if self.game_session:
            normalized = self.game_session.normalize_room(path, flow.request.method, body) or normalized
        if normalized:
            flow.response.content = json.dumps(body).encode()
            for header in ('ETag', 'Content-MD5', 'Digest'):
                flow.response.headers.pop(header, None)
        if self.records:
            if self.presentation.user_id:
                self.records.user_id = self.presentation.user_id
            self.records.response(flow)

    def error(self, flow):
        self.network_selection.observe(flow, 'error')

    def http_connect(self, flow):
        try:
            self.network_selection.connection(flow.request.host, 'connect')
        except Exception:
            pass

    def tls_failed_client(self, data):
        self.network_selection.tls_failure(data, 'tls-client-failed')

    def tls_failed_server(self, data):
        self.network_selection.tls_failure(data, 'tls-server-failed')

    def websocket_start(self, flow):
        self.network_selection.observe(flow, 'websocket-connected')

    def websocket_message(self, flow):
        if not is_staging(flow.request.host):
            return
        self.network_selection.websocket_message(flow)
        self.slot_websocket(flow)
        self.matching_websocket(flow)
        if self.game:
            self.game.websocket_message(flow)

    def slot_websocket(self, flow):
        if self.slot and flow.websocket:
            message = flow.websocket.messages[-1]
            if message.from_client and message.is_text and not message.injected:
                try:
                    frames = [json.loads(line) for line in message.text.splitlines() if line]
                except (ValueError, TypeError):
                    frames = []
                blocked = [frame for frame in frames if isinstance(frame, dict)
                           and frame.get('method') == 9 and isinstance(frame.get('params'), dict)
                           and isinstance(frame['params'].get('data'), dict)
                           and re.fullmatch(r'/v2/slot_machine/user/[^/]+/(energy|spin)',
                                            str(frame['params']['data'].get('path'))) is not None]
                if blocked:
                    kept = [frame for frame in frames if frame not in blocked]
                    if kept:
                        message.content = '\n'.join(json.dumps(frame) for frame in kept).encode()
                    else:
                        message.drop()
                    replies = []
                    for frame in blocked:
                        path = frame['params']['data']['path']
                        user_id = path.split('/')[4]
                        valid_user = self.presentation.user_id and user_id == self.presentation.user_id
                        data = self.slot_result(path.endswith('/spin')) if valid_user else {
                            'ok': False, 'error': 'unknown_user'}
                        if isinstance(frame.get('id'), int):
                            replies.append({'id': frame['id'], 'result': {'data': data}})
                    if replies:
                        ctx.master.commands.call('inject.websocket', flow, True,
                                                 '\n'.join(json.dumps(reply) for reply in replies).encode(), True)

    def matching_websocket(self, flow):
        if self.matching and flow.websocket:
            message = flow.websocket.messages[-1]
            if message.from_client and message.is_text and not message.injected:
                try:
                    frames = [json.loads(line) for line in message.text.splitlines() if line]
                except (ValueError, TypeError):
                    frames = []
                blocked = [frame for frame in frames if isinstance(frame, dict)
                           and frame.get('method') == 9 and isinstance(frame.get('params'), dict)
                           and isinstance(frame['params'].get('data'), dict)
                           and frame['params']['data'].get('path') in self.matching_paths]
                if blocked:
                    kept = [frame for frame in frames if frame not in blocked]
                    if kept:
                        message.content = '\n'.join(json.dumps(frame) for frame in kept).encode()
                    else:
                        message.drop()
                    replies = [{'id': frame['id'], 'result': {'data': {'ok': True, 'result': {}}}}
                               for frame in blocked if isinstance(frame.get('id'), int)]
                    if replies:
                        ctx.master.commands.call('inject.websocket', flow, True,
                                                 '\n'.join(json.dumps(reply) for reply in replies).encode(), True)

    def websocket_end(self, flow):
        if self.game:
            self.game.websocket_end(flow)

    async def request(self, flow):
        self.network_selection.room_profile_request(flow)
        if self.selection_faults.request(flow):
            return
        if await self.launch.request(flow):
            return
        path = urlsplit(flow.request.path).path
        if flow.request.host != 'test-mitmproxy.invalid' and (
                flow.request.method in ('OPTIONS', 'CONNECT') or not is_staging(flow.request.host)):
            self.fixtures.request(flow)
            return
        buy_in_request = partial(self.buy_in_message_retry.request, user_id=self.presentation.user_id)
        for handler in (self.network_request, self.username_request, self.club_search_request, buy_in_request,
                        self.club_rooms_request, self.auto_rebuy_request, self.invitable_request,
                        self.skeleton_request, self.slot_request, self.matching_request, self.session_request):
            await handler(flow, path)
            if flow.response:
                return
        if self.game:
            self.game.request(flow)
        elif self.records:
            await self.records.request(flow)
        if flow.response:
            return
        if flow.request.host == 'test-mitmproxy.invalid':
            self.control_status(flow)
            return
        self.fixtures.request(flow)

    def control_status(self, flow):
        if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
            flow.response = http.Response.make(403, b'Forbidden')
        else:
            flow.response = http.Response.make(200, b'{"scenario":"visual-stable"}')

    async def network_request(self, flow, path):
        if flow.request.host == 'test-mitmproxy.invalid' and path == '/android/network-selection':
            if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
                flow.response = http.Response.make(403, b'Forbidden')
            elif flow.request.method != 'GET':
                flow.response = http.Response.make(405, b'Method not allowed')
            else:
                flow.response = http.Response.make(200, json.dumps(self.network_selection.snapshot()).encode(),
                                                   {'Content-Type': 'application/json'})
            return

    async def username_request(self, flow, path):
        if self.game:
            lookup = username_lookup_response(flow.request, os.environ.get('VISUAL_USERNAME'))
            if lookup is not None:
                flow.response = http.Response.make(200, json.dumps(lookup).encode(),
                                                   {'Content-Type': 'application/json'})
                return

    async def club_search_request(self, flow, path):
        if flow.request.host == 'test-mitmproxy.invalid' and path == '/android/club-search':
            if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
                flow.response = http.Response.make(403, '无权访问'.encode())
                return
            if flow.request.method == 'POST':
                try:
                    self.club_search_fixture.configure(json.loads(flow.request.content)['active'])
                except (ValueError, KeyError, TypeError):
                    flow.response = http.Response.make(400, '俱乐部搜索配置无效'.encode())
                    return
            elif flow.request.method != 'GET':
                flow.response = http.Response.make(405, '请求方法不受支持'.encode())
                return
            flow.response = http.Response.make(200, json.dumps(self.club_search_fixture.status()).encode(),
                                               {'Content-Type': 'application/json'})
            return
        club_search_response = self.club_search_fixture.response_for(flow.request)
        if club_search_response is not None:
            flow.response = http.Response.make(200, json.dumps(club_search_response).encode(),
                                               {'Content-Type': 'application/json'})
            return

    async def club_rooms_request(self, flow, path):
        if flow.request.host == 'test-mitmproxy.invalid' and path == '/native/club-rooms':
            if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
                flow.response = http.Response.make(403, b'Forbidden')
                return
            if flow.request.method == 'POST':
                try:
                    active = json.loads(flow.request.content).get('active')
                except (ValueError, TypeError, AttributeError):
                    active = None
                if not isinstance(active, bool):
                    flow.response = http.Response.make(400, b'Invalid club room state')
                    return
                self.club_rooms_active = active
                self.club_rooms.club_room_requests = {}
            flow.response = http.Response.make(200, json.dumps({
                'active': self.club_rooms_active,
                'requests': self.club_rooms.club_room_requests,
            }).encode(), {'Content-Type': 'application/json'})
            return
        if self.club_rooms_active and is_staging(flow.request.host):
            result = self.club_rooms.fixture(flow)
            if result is not None:
                self.club_rooms.club_room_requests[path] = self.club_rooms.club_room_requests.get(path, 0) + 1
                flow.response = http.Response.make(200, json.dumps({'ok': True, 'result': result}).encode(),
                    {'Content-Type': 'application/json'})
                return

    async def auto_rebuy_request(self, flow, path):
        if self.game and flow.request.host == 'test-mitmproxy.invalid' \
                and path == '/android/auto-rebuy-hold':
            if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
                flow.response = http.Response.make(403, b'Forbidden')
                return
            if flow.request.method == 'POST':
                settings = json.loads(flow.request.content)
                self.auto_rebuy_hold = settings.get('hold') is True
                if self.auto_rebuy_hold:
                    self.auto_rebuy_requested = False
                    self.auto_rebuy_release.clear()
                else:
                    self.auto_rebuy_release.set()
            flow.response = http.Response.make(200, json.dumps({'hold': self.auto_rebuy_hold,
                'requested': self.auto_rebuy_requested}).encode(), {'Content-Type': 'application/json'})
            return
        if self.game and self.auto_rebuy_hold and flow.request.method == 'PUT' \
                and re.fullmatch(r'/v10/texas_holdem/room/[^/]+/user_settings/enable_auto_rebuy', path):
            self.auto_rebuy_requested = True
            try:
                await asyncio.wait_for(self.auto_rebuy_release.wait(), timeout=45)
            except asyncio.TimeoutError:
                flow.response = http.Response.make(504, b'Visual auto-rebuy hold expired')
                return
            # 释放后回放成功响应；隔离房间的真实后端可能拒绝修改设置。
            flow.response = http.Response.make(200, b'{"ok":true,"result":{"auto_rebuy":true}}',
                                               {'Content-Type': 'application/json'})
            return

    async def invitable_request(self, flow, path):
        if self.invitable and path == '/v2/building/rooms' and flow.request.method == 'PUT':
            room = {'room_id': '00000000-0000-4000-8000-000000000099', 'room_name': 'TestRoom',
                    'created_at': '2026-01-01T00:00:00Z', 'creator_id': 'visual-user-id',
                    'building_id': 'visual-house-id', 'building_type': 'house', 'game_type': 'texas_holdem',
                    'room_status': 'opening', 'timer_status': 'wait_for_timing',
                    'remaining_seconds': 3600, 'booking_seconds': 3600, 'seat_occupied': 0,
                    'options': {'game_version': {'type': 'texas_holdem', 'variant': 'normal',
                                                 'buildNumber': 1, 'engineType': 'react_native'}},
                    'game_config': {'currency': 'coin', 'small_blind': 1, 'big_blind': 2, 'ante': 0,
                                    'minimum_buy_in': 100, 'seat_quantity': 9,
                                    'variation': 'texas_holdem'}}
            flow.response = http.Response.make(200, json.dumps({'ok': True, 'result': [room]}).encode(),
                                               {'Content-Type': 'application/json'})
            return

    async def skeleton_request(self, flow, path):
        if self.skeleton and flow.request.host == 'test-mitmproxy.invalid' and path == '/android/skeleton':
            if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
                flow.response = http.Response.make(403, b'Forbidden')
                return
            if flow.request.method == 'POST':
                settings = json.loads(flow.request.content)
                self.skeleton_hold = settings.get('hold') is True
                if not self.skeleton_hold:
                    self.skeleton_release.set()
                else:
                    self.skeleton_release.clear()
            flow.response = http.Response.make(200, json.dumps({'loaded': self.skeleton_loaded,
                'holding': self.skeleton_hold}).encode(), {'Content-Type': 'application/json'})
            return
        if self.skeleton and path == '/v10/club' and flow.request.method == 'GET' \
                and 'user_id' in urlsplit(flow.request.path).query:
            body = {'ok': True, 'result': {'clubs': [{'id': club['id']} for club in self.skeleton_clubs]}}
            flow.response = http.Response.make(200, json.dumps(body).encode(), {'Content-Type': 'application/json'})
            return
        if self.skeleton and path == '/v10/clubs' and flow.request.method == 'PUT':
            if self.skeleton_hold:
                await self.skeleton_release.wait()
            self.skeleton_loaded += 1
            flow.response = http.Response.make(200, json.dumps({'ok': True, 'result': self.skeleton_clubs}).encode(),
                                               {'Content-Type': 'application/json'})
            return

    async def slot_request(self, flow, path):
        if self.slot and flow.request.host == 'test-mitmproxy.invalid' and urlsplit(flow.request.path).path == '/android/slot':
            if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
                flow.response = http.Response.make(403, b'Forbidden')
                return
            if flow.request.method == 'POST':
                try:
                    settings = json.loads(flow.request.content)
                except (ValueError, TypeError):
                    settings = {}
                if settings.get('currency') not in ('coin', 'currency_diamond', 'energy'):
                    flow.response = http.Response.make(400, b'Invalid slot currency')
                    return
                self.slot_currency = settings['currency']
                self.slot_no_energy = settings.get('noEnergy') is True
            flow.response = http.Response.make(200, json.dumps({'spins': self.slot_spins,
                'currency': self.slot_currency, 'noEnergy': self.slot_no_energy}).encode(),
                {'Content-Type': 'application/json'})
            return
        if self.slot and re.fullmatch(r'/v10/wallet/[^/]+', urlsplit(flow.request.path).path) \
                and flow.request.method == 'PUT':
            requested_user = urlsplit(flow.request.path).path.split('/')[3]
            if not self.presentation.user_id or requested_user != self.presentation.user_id:
                flow.response = http.Response.make(403, b'Unknown slot account')
                return
            wallet = {'ok': True, 'result': {'currencies': [
                {'code': 'coin', 'name': '金币', 'balance': '10000'},
                {'code': 'diamond', 'name': '钻石', 'balance': '60'}]}}
            flow.response = http.Response.make(200, json.dumps(wallet).encode(),
                {'Content-Type': 'application/json'})
            return
        if self.slot and re.fullmatch(r'/v2/slot_machine/user/[^/]+/(energy|spin)',
                                      urlsplit(flow.request.path).path):
            path = urlsplit(flow.request.path).path
            valid_user = self.presentation.user_id and path.split('/')[4] == self.presentation.user_id
            data = self.slot_result(path.endswith('/spin')) if valid_user else {'ok': False, 'error': 'unknown_user'}
            flow.response = http.Response.make(200, json.dumps(data).encode(), {'Content-Type': 'application/json'})
            return

    async def matching_request(self, flow, path):
        if self.matching and urlsplit(flow.request.path).path in self.matching_paths:
            flow.response = http.Response.make(200, b'{"ok":true,"result":{}}',
                                               {'Content-Type': 'application/json'})
            return

    async def session_request(self, flow, path):
        if self.game and flow.request.host == 'test-mitmproxy.invalid' and urlsplit(flow.request.path).path == '/android/session':
            if flow.request.headers.get('X-E2E-Control-Token') != os.environ['MITMPROXY_CONTROL_TOKEN']:
                flow.response = http.Response.make(403, b'Forbidden')
            else:
                flow.response = http.Response.make(200, json.dumps({
                    'account': self.game_session.account, 'room': self.game_session.room}).encode(),
                    {'Content-Type': 'application/json'})
            return

    def slot_result(self, spin):
        energy = {'user_energy': {'total_energy': 0}, 'energy_factory': {
            'capacity': 50, 'quantity': 50, 'remaining_production_time': '00:00:00'}}
        if not spin:
            return {'ok': True, 'result': energy}
        self.slot_spins += 1
        if self.slot_no_energy:
            return {'ok': False, 'error': 'energy_not_enough', 'error_description': 'No energy'}
        currency = self.slot_currency
        return {'ok': True, 'result': {**energy, 'outcome': [currency, currency, currency],
            'reward': {'outcome_pattern': 'three', 'prize': {
                'coin': 100 if currency == 'coin' else 0,
                'diamond': 5 if currency == 'currency_diamond' else 0,
                'energy': 10 if currency == 'energy' else 0}}}}


addons = [AndroidVisualProxy()]
