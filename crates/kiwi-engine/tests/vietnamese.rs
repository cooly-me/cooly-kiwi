//! Vietnamese analysis earns its place: on a small Vietnamese and English corpus whose
//! Vietnamese words collide once their diacritics are folded away (`toán` and `toàn`,
//! `bán`, `bàn` and `bạn`, `tiền` and `tiên`), the analyzer that keeps diacritics in its
//! main terms, adds the folded term at a lower weight and indexes syllable bigrams ranks
//! better than analysis that folds everything (the analysis before it, reproduced by
//! folding the corpus and the queries first). Queries typed without diacritics still
//! find their answer, and English ranks as before. The lexical tiers alone are compared.

#![allow(clippy::unwrap_used)]

mod common;

use common::*;
use kiwi_engine::query::Tool;
use kiwi_engine::query::api::*;
use unicode_normalization::UnicodeNormalization;

/// Text without its diacritics, its layout kept.
fn fold(text: &str) -> String {
    text.nfd()
        .filter(|c| !matches!(*c as u32, 0x0300..=0x036F))
        .map(|c| match c {
            'đ' => 'd',
            'Đ' => 'D',
            other => other,
        })
        .collect()
}

const DOCS: [(&str, &str, &str); 10] = [
    (
        "vi/thanh-toan.md",
        "Thanh toán trả góp",
        "Khách hàng có thể thanh toán đơn hàng bằng hình thức trả góp qua thẻ tín dụng của ngân hàng. Mỗi kỳ thanh toán được ghi vào sổ cái của công ty.",
    ),
    (
        "vi/thanh-tra.md",
        "Thanh tra toàn diện",
        "Thanh tra toàn diện: thanh tra toàn bộ hồ sơ, thanh tra toàn bộ kho, trả lời góp ý.",
    ),
    (
        "vi/ban-hang.md",
        "Bán hàng trực tuyến",
        "Người bán đăng sản phẩm lên trang web, quy trình bán hàng gồm nhận đơn, đóng gói và giao hàng cho người mua.",
    ),
    (
        "vi/ban-ghe.md",
        "Bàn hàng ghế",
        "Bàn và hàng ghế trong hội trường: bàn dài, hàng ghế đầu, bàn chủ tọa, hàng ghế sau.",
    ),
    (
        "vi/ban-be.md",
        "Bạn bè đồng nghiệp",
        "Bạn bè trong công ty cùng ăn trưa; bạn mới được giới thiệu với bạn bè cũ trong tuần đầu tiên làm việc.",
    ),
    (
        "vi/ban-be-tong.md",
        "Bàn bê tông",
        "Bàn bê tông ngoài sân: bàn bê tông nặng, bê bàn cần hai người.",
    ),
    (
        "vi/tien-thuong.md",
        "Tiền thưởng cuối năm",
        "Tiền thưởng cuối năm được tính theo kết quả kinh doanh và trả cùng lương tháng mười hai cho mọi nhân viên.",
    ),
    (
        "vi/tien-nu.md",
        "Tiên thưởng trăng",
        "Tiên nữ thưởng trăng, tiên ông thưởng trà, tiên cảnh trong truyện.",
    ),
    (
        "en/payments.md",
        "Installment payments",
        "Buyers can pay an order in installments with a credit card; each installment is booked in the ledger.",
    ),
    (
        "en/desks.md",
        "Desks and offices",
        "Every employee has a desk by the window; desks have a locking drawer and the office is shared.",
    ),
];

/// `(queries, answer)`; the first five need diacritics to tell their answer apart.
const QUESTIONS: [(&[&str], &str); 9] = [
    (&["thanh toán trả góp"], "vi/thanh-toan"),
    (&["bán hàng"], "vi/ban-hang"),
    (&["bàn bê tông"], "vi/ban-be-tong"),
    (&["tiền thưởng"], "vi/tien-thuong"),
    (&["bạn bè"], "vi/ban-be"),
    (&["thanh toan tra gop"], "vi/thanh-toan"),
    (&["tien thuong cuoi nam"], "vi/tien-thuong"),
    (&["installment payments ledger"], "en/payments"),
    (&["desk drawer window"], "en/desks"),
];

fn corpus(folded: bool) -> Served {
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", "*  label=public\n");
    repo.set(
        ".kiwi/principals.yaml",
        "principals:\n  - id: reader\nclients:\n  - id: cli\n",
    );
    repo.set(
        ".kiwi/policy.cedar",
        "permit (principal, action == Kiwi::Action::\"read\", resource);\n",
    );
    for (path, title, body) in DOCS {
        let text = format!("---\nsummary: {title}.\n---\n# {title}\n\n{body}\n");
        repo.set(path, if folded { fold(&text) } else { text });
    }
    let (store, _) = fresh(&repo, "c1", "2026-11-23").unwrap();
    Served::new(store.manifest.as_ref().unwrap(), &store.blocks, &[])
}

/// The reciprocal rank of each question's answer.
fn ranks(served: &Served, folded: bool) -> Vec<f64> {
    let view = served.view("reader", "cli", "stdio");
    QUESTIONS
        .iter()
        .map(|(queries, answer)| {
            let queries = queries
                .iter()
                .map(|q| if folded { fold(q) } else { (*q).to_owned() })
                .collect();
            let json = ask_with(
                &[served],
                std::slice::from_ref(&view),
                &Tool::Search(SearchRequest {
                    queries,
                    ..SearchRequest::default()
                }),
                false,
            );
            let response: SearchResponse = serde_json::from_str(&json).unwrap();
            response
                .results
                .iter()
                .position(|r| r.id == *answer)
                .map_or(0.0, |rank| 1.0 / (rank as f64 + 1.0))
        })
        .collect()
}

#[test]
fn diacritics_and_bigrams_rank_vietnamese_better() {
    let new = ranks(&corpus(false), false);
    let old = ranks(&corpus(true), true);
    let mean = |v: &[f64]| v.iter().sum::<f64>() / v.len() as f64;
    // Every question is answered first with Vietnamese analysis.
    assert!(new.iter().all(|r| *r == 1.0), "{new:?}");
    // Folding everything loses some of the questions that need diacritics…
    assert!(mean(&old[..5]) < mean(&new[..5]), "{old:?} against {new:?}");
    // …and no question ranks worse.
    for (i, (n, o)) in new.iter().zip(&old).enumerate() {
        assert!(n >= o, "question {i}: {n} < {o}");
    }
}
