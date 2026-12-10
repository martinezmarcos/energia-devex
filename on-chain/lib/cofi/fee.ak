use aiken/collection/list
use aiken/math
use cofi/types.{Party}

pub fn fee(total: Int, bps: Int, minimum: Int) -> Int {
  math.max(minimum, total * bps / 10_000)
}

pub fn split_fee(fee: Int, parties: List<Party>) -> List<Int> {
  expect [_, ..rest] = parties
  let total = list.foldl(parties, 0, fn(party, sum) { sum + party.amount })
  expect total > 0
  let shares = list.map(rest, fn(party) { fee * party.amount / total })
  [fee - list.foldl(shares, 0, fn(share, sum) { sum + share }), ..shares]
}
