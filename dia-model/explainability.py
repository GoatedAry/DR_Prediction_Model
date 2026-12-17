import cv2
import numpy as np
import torch
import torch.nn as nn


def get_last_conv_layer(model):
    last_conv_layer = None
    for module in model.modules():
        if isinstance(module, nn.Conv2d):
            last_conv_layer = module
    if last_conv_layer is None:
        raise ValueError("Could not find a convolutional layer in the model.")
    return last_conv_layer


def get_base_gradcam(model, input_tensor, predicted_class):
    """Computes a normalized [0, 1] Grad-CAM saliency map without external dependencies or hook leaks."""
    target_layer = get_last_conv_layer(model)
    activations = []
    gradients = []

    def forward_hook(_module, _inp, output):
        activations.append(output)

    def backward_hook(_module, _grad_inp, grad_out):
        gradients.append(grad_out[0])

    fwd_handle = target_layer.register_forward_hook(forward_hook)
    bwd_handle = target_layer.register_full_backward_hook(backward_hook)

    try:
        model.eval()
        model.zero_grad(set_to_none=True)
        with torch.enable_grad():
            cam_input = input_tensor.detach().clone().requires_grad_(True)
            logits = model(cam_input)
            target_score = logits[:, int(predicted_class)].sum()
            target_score.backward()
    finally:
        fwd_handle.remove()
        bwd_handle.remove()
        model.zero_grad(set_to_none=True)

    if not activations or not gradients:
        h, w = input_tensor.shape[2], input_tensor.shape[3]
        return np.zeros((h, w), dtype=np.float32)

    acts = activations[0].detach()
    grads = gradients[0].detach()
    weights = grads.mean(dim=(2, 3), keepdim=True)
    cam = torch.relu((weights * acts).sum(dim=1)).squeeze(0).cpu().numpy()
    cam = np.nan_to_num(cam, nan=0.0, posinf=0.0, neginf=0.0).astype(np.float32)

    target_h, target_w = input_tensor.shape[2], input_tensor.shape[3]
    if cam.shape != (target_h, target_w):
        cam = cv2.resize(cam, (target_w, target_h), interpolation=cv2.INTER_LINEAR)

    cam_min = float(cam.min())
    cam_max = float(cam.max())
    if cam_max > cam_min:
        cam = (cam - cam_min) / (cam_max - cam_min)
    else:
        cam = np.zeros((target_h, target_w), dtype=np.float32)

    return cam


def generate_standard_heatmap_overlay(grayscale_cam, raw_image_pil, image_size=224):
    raw_image_resized = raw_image_pil.convert("RGB").resize((image_size, image_size))
    img_float = np.array(raw_image_resized, dtype=np.float32) / 255.0

    cam = np.nan_to_num(grayscale_cam, nan=0.0, posinf=1.0, neginf=0.0)
    cam = np.clip(cam, 0.0, 1.0)
    if cam.shape != (image_size, image_size):
        cam = cv2.resize(cam.astype(np.float32), (image_size, image_size), interpolation=cv2.INTER_LINEAR)

    heatmap_bgr = cv2.applyColorMap((cam * 255.0).astype(np.uint8), cv2.COLORMAP_JET)
    heatmap_rgb = cv2.cvtColor(heatmap_bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    blended = 0.5 * heatmap_rgb + 0.5 * img_float
    blended = blended / max(float(blended.max()), 1e-8) if blended.max() > 1.0 else blended
    return np.clip(blended * 255.0, 0, 255).astype(np.uint8)


def extract_bounding_box_coordinates(grayscale_cam, threshold):
    """
    Dynamically thresholds the raw heatmap and extracts JSON-friendly coordinates.
    """
    cam_clean = np.clip(np.nan_to_num(grayscale_cam, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    cam_uint8 = (cam_clean * 255).astype(np.uint8)
    _, binarized_mask = cv2.threshold(cam_uint8, int(threshold * 255), 255, cv2.THRESH_BINARY)
    contours, _ = cv2.findContours(binarized_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    boxes = []
    for contour in contours:
        if cv2.contourArea(contour) > 50:
            x, y, w, h = cv2.boundingRect(contour)
            boxes.append({
                "x": int(x),
                "y": int(y),
                "width": int(w),
                "height": int(h),
            })

    return boxes
