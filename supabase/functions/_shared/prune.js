// 오래된 글 정리: 방마다 '최근 300개에 들지 않고' + '60일이 지난' 글만 지워요 (두 조건 모두).
// 그 글에 붙은 사진 파일도 저장소에서 같이 지워요. 한 번 지우면 되돌릴 수 없어요.
// AI는 방마다 최근 40개만 읽어요.
export const KEEP_RECENT = 300;
export const KEEP_DAYS = 60;

export async function pruneOldMessages(db, { keep = KEEP_RECENT, days = KEEP_DAYS, dry = false, now = Date.now() } = {}) {
  const before = new Date(now - days * 24 * 3600 * 1000).toISOString();
  const { data: rooms, error } = await db.from('rooms').select('id, name');
  if (error) throw new Error('방 목록을 못 읽었어요: ' + error.message);
  const report = [];
  for (const room of rooms || []) {
    // 이 방에서 최근 keep번째 글의 번호. 이보다 작은 번호만 지울 수 있어요.
    const { data: nth } = await db.from('messages').select('id').eq('room_id', room.id).order('id', { ascending: false }).range(keep - 1, keep - 1);
    const cutoffId = nth?.[0]?.id;
    if (!cutoffId) continue; // 글이 keep개 이하면 건드리지 않아요
    let msgs = 0;
    let photos = 0;
    let afterId = 0; // 미리보기(dry)에서 다음 묶음으로 넘어가는 표시
    for (;;) {
      const { data: batch } = await db
        .from('messages')
        .select('id, image_path')
        .eq('room_id', room.id)
        .gt('id', afterId)
        .lt('id', cutoffId)
        .lt('created_at', before)
        .order('id', { ascending: true })
        .limit(500);
      if (!batch || !batch.length) break;
      const paths = batch.map((m) => m.image_path).filter(Boolean);
      if (!dry) {
        for (let i = 0; i < paths.length; i += 100) {
          const { error: e } = await db.storage.from('room-images').remove(paths.slice(i, i + 100));
          if (e) throw new Error('사진을 지우지 못했어요: ' + (e.message || e));
        }
        const { error: e2 } = await db.from('messages').delete().in('id', batch.map((m) => m.id));
        if (e2) throw new Error('글을 지우지 못했어요: ' + e2.message);
      }
      msgs += batch.length;
      photos += paths.length;
      afterId = batch[batch.length - 1].id;
      if (batch.length < 500) break;
    }
    if (msgs) report.push({ room: room.name, messages: msgs, photos });
  }
  return { dry, keep, days, before, rooms: report, messages: report.reduce((s, r) => s + r.messages, 0), photos: report.reduce((s, r) => s + r.photos, 0) };
}
