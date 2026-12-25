/*
 * 送信待ち。この端末で変えたもの（要約・PC への頼みごと・ノート・消した要約の控え）を、必ず Drive に届ける。
 *
 *   rev  … 何か変えるたびに1つ増える番号
 *   sent … Drive に送れた番号。rev より小さければ、まだ送れていないものがある
 *
 * 送れなかったことを覚えておかないと、電波が戻っても誰も送り直さない（以前は、次に別のことで
 * 送る機会が来るまで届かなかった）。rev は、変えたものと同じ取引で端末に書くこと。
 *
 * 送るのは1つずつ。同時に2つ走ると、先に作った古い中身が後から届いて、新しい中身を消す。
 */
export function createOutbox({ upload, save }) {
  let rev = 0;
  let sent = 0;
  let opened = false; // 端末の記録を読み終えるまでは送らない（空の中身で Drive の分を消してしまう）
  let sending = 0;
  let line = Promise.resolve();

  async function sendNow(how) {
    if (!opened || sent >= rev) return; // 送るものが無い（前の番で、一緒に送れている）
    // 中身は、許可を受け取るなどの待ち時間の後に作る。どの番号までの分かを、作った時に控える
    let taken = 0;
    await upload({ ...how, taken: () => (taken = rev) });
    sent = Math.max(sent, taken);
    await save();
  }

  return {
    /** 起動のとき、端末の記録を読み終えたら呼ぶ。saved が無ければ、この仕組みより前の版の記録 */
    open(saved, hasSomething) {
      if (saved) ({ rev, sent } = saved);
      else if (hasSomething) rev = 1; // 送れたかどうか分からないので、1回送る
      opened = true;
    },
    /** 何か変えた。返り値は、その変更の番号 */
    change: () => ++rev,
    record: () => ({ rev, sent }),
    get pending() {
      return sent < rev;
    },
    get sending() {
      return sending > 0;
    },
    isSent: (n) => (n || 0) <= sent,
    /** 送信待ちがあれば送る。送れなければ、待ちに残したまま失敗を投げる */
    flush(how) {
      sending++;
      const turn = line.then(() => sendNow(how)).finally(() => sending--);
      line = turn.catch(() => {});
      return turn;
    },
  };
}
