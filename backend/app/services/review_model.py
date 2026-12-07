import csv
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score, classification_report, f1_score
from sklearn.model_selection import train_test_split
from sklearn.pipeline import Pipeline

from app.core.config import settings


DATASET_PATH = Path(__file__).resolve().parents[2] / "data" / "reviews.csv"
_pipeline: Pipeline | None = None
_metrics: dict[str, Any] | None = None


def _load_training_data() -> tuple[list[str], list[int]]:
    texts: list[str] = []
    labels: list[int] = []
    with DATASET_PATH.open(encoding="utf-8", newline="") as dataset:
        for row in csv.DictReader(dataset):
            texts.append(row["text"])
            labels.append(int(row["label"]))
    if len(set(labels)) != 2 or len(texts) < 12:
        raise RuntimeError("The review sample dataset must contain at least 12 examples from both classes.")
    return texts, labels


def get_model() -> Pipeline:
    global _pipeline, _metrics
    if _pipeline is not None:
        return _pipeline

    texts, labels = _load_training_data()
    train_texts, test_texts, train_labels, test_labels = train_test_split(
        texts, labels, test_size=0.25, random_state=23, stratify=labels
    )
    model = Pipeline(
        [
            ("tfidf", TfidfVectorizer(ngram_range=(1, 2), min_df=1, sublinear_tf=True)),
            ("classifier", LogisticRegression(max_iter=1000, class_weight="balanced")),
        ]
    )
    model.fit(train_texts, train_labels)
    predictions = model.predict(test_texts)
    _metrics = {
        "dataset": "backend/data/reviews.csv (small, illustrative hand-labelled sample)",
        "samples": len(texts),
        "train_samples": len(train_texts),
        "test_samples": len(test_texts),
        "accuracy": round(float(accuracy_score(test_labels, predictions)), 4),
        "macro_f1": round(float(f1_score(test_labels, predictions, average="macro")), 4),
        "classification_report": classification_report(
            test_labels,
            predictions,
            labels=[0, 1],
            target_names=["likely_authentic", "suspicious"],
            output_dict=True,
            zero_division=0,
        ),
        "limitation": "Synthetic/illustrative data is not representative of marketplace reviews; do not treat these metrics as production validation.",
    }

    _pipeline = Pipeline(
        [
            ("tfidf", TfidfVectorizer(ngram_range=(1, 2), min_df=1, sublinear_tf=True)),
            ("classifier", LogisticRegression(max_iter=1000, class_weight="balanced")),
        ]
    )
    _pipeline.fit(texts, labels)
    return _pipeline


def model_metrics() -> dict[str, Any]:
    get_model()
    if _metrics is None:
        raise RuntimeError("Review model evaluation metrics were not initialized.")
    return _metrics


def _normalized(text: str) -> str:
    return re.sub(r"\W+", " ", text.casefold()).strip()


def review_assessments(reviews: list[str]) -> list[dict[str, Any]]:
    model = get_model()
    normalized_texts = [_normalized(text) for text in reviews]
    duplicate_indexes = {
        index
        for index, normalized in enumerate(normalized_texts)
        if normalized and normalized_texts.count(normalized) > 1
    }
    probabilities = model.predict_proba(reviews)
    classes = list(model.named_steps["classifier"].classes_)
    suspicious_column = classes.index(1)
    results: list[dict[str, Any]] = []
    for index, text in enumerate(reviews):
        suspicious_probability = float(probabilities[index][suspicious_column])
        is_duplicate = index in duplicate_indexes
        signals: list[str] = []
        if is_duplicate:
            signals.append("Exact duplicate wording in supplied samples")
        if len(re.findall(r"https?://|www\.", text, flags=re.IGNORECASE)):
            signals.append("Contains a link")
        if len(re.findall(r"[!?]{3,}", text)) > 0 or len(re.findall(r"\b(buy now|must buy|five stars)\b", text, flags=re.IGNORECASE)) > 1:
            signals.append("Promotional or repeated emphasis")
        repeated_phrases = len(
            re.findall(
                r"\b(?:best product ever|highly recommend|perfect in every way|must buy)\b",
                text,
                flags=re.IGNORECASE,
            )
        )
        if repeated_phrases >= 2:
            signals.append("Templated promotional wording; AI authorship cannot be verified")

        classification = (
            "suspicious"
            if suspicious_probability >= 0.6 or is_duplicate
            else "likely_authentic"
            if suspicious_probability <= 0.4
            else "uncertain"
        )
        results.append(
            {
                "reviewNumber": index + 1,
                "classification": classification,
                "confidencePercent": round(max(suspicious_probability, 1 - suspicious_probability) * 100),
                "suspiciousProbability": round(suspicious_probability * 100, 2),
                "reason": (
                    "; ".join(signals)
                    if signals
                    else "Text-model estimate only; reviewer identity and purchase verification were not available."
                ),
                "text": text,
                "isDuplicate": is_duplicate,
                "signals": signals,
                "sentiment": _sentiment(text),
            }
        )
    return results


def _sentiment(text: str) -> str:
    classifier = _transformer_sentiment()
    if classifier is not None:
        prediction = classifier(text[:512])[0]
        label = str(prediction["label"]).lower()
        if "pos" in label:
            return "positive"
        if "neg" in label:
            return "negative"
        return "neutral"
    positive = len(re.findall(r"\b(good|great|love|excellent|perfect|happy|recommend|comfortable)\b", text, re.I))
    negative = len(re.findall(r"\b(bad|poor|broken|late|wrong|disappointed|return|problem|defect)\b", text, re.I))
    if positive > negative:
        return "positive"
    if negative > positive:
        return "negative"
    return "neutral"


@lru_cache(maxsize=1)
def _transformer_sentiment():
    if not settings.transformers_sentiment_model:
        return None
    try:
        from transformers import pipeline
    except ImportError as error:
        raise RuntimeError(
            "TRANSFORMERS_SENTIMENT_MODEL is set, but install requirements-ai.txt first."
        ) from error
    return pipeline(
        "sentiment-analysis",
        model=settings.transformers_sentiment_model,
        truncation=True,
    )

